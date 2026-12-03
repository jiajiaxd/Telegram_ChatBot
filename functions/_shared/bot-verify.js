import { parseAdminIds, parseBoundedInt, randId, secureRandomInt, secureShuffle, withUserLock } from './bot-utils.js';
import { forwardUserMessage } from './bot-forward.js';
import { getTurnstileOrigin } from './turnstile-config.js';

const resetKey = uid => `verify-reset:${uid}`;
export const turnstileKey = id => `turnstile:${id}`;

export function withVerificationLock(kv, uid, fn) {
  return withUserLock(kv, `verify:${uid}`, fn);
}

const boldDigits = [...'𝟎𝟏𝟐𝟑𝟒𝟓𝟔𝟕𝟖𝟗'];
const boldNumber = value => String(value).replace(/[0-9]/g, digit => boldDigits[Number(digit)]);

export function makeMathChallenge(id) {
  const op = secureRandomInt(3);
  const b = secureRandomInt(8) + 2;
  // 4 − 2 和 4 ÷ 2 的结果相同，b 为 2 时从商为 3 的题目开始。
  const quotient = b === 2 ? secureRandomInt(7) + 3 : secureRandomInt(8) + 2;
  const a = b * quotient;
  const results = [a + b, a - b, a * b, quotient];
  const options = secureShuffle(results);
  return {
    question: `<b>${boldNumber(a)} ${['🇨🇭', '🇧🇼', '🇯🇲'][op]} ${boldNumber(b)} 🟰 ❓</b>`,
    answerIndex: options.indexOf(results[op]),
    kb: [options.map((n, i) => ({ text: boldNumber(n), callback_data: `v:${id}:${i}` }))],
  };
}

function getTimeout(settings) {
  return parseBoundedInt(settings.VERIFICATION_TIMEOUT, 300, 60, 900);
}

export async function clearVerification({ db, kv }, uid, record) {
  await db.delVerify(uid);
  if (record?.challenge_id) await kv.delete(turnstileKey(record.challenge_id));
  if (record?.web_verify_id) await kv.delete(`webverify:${record.web_verify_id}`);
  await kv.delete(`pending:${uid}`);
}

async function closeChallenge({ tg }, uid, record, text) {
  const msgId = record?.verify_msg_id;
  if (msgId) await tg.editText({ chatId: uid, msgId, text, kb: [] });
}

function scheduleTimeout(ctx, uid, id, timeout) {
  const timer = setTimeout(() => {
    withVerificationLock(ctx.kv, uid, async () => {
      const record = await ctx.db.getVerify(uid);
      if (!record || record.challenge_id !== id || record.expires_at > Date.now()) return;
      await clearVerification(ctx, uid, record);
      await closeChallenge(ctx, uid, record, ctx.t('verify.expired'));
    }).catch(e => console.error('[verify] timeout cleanup:', e));
  }, timeout * 1000 + 1000);
  timer?.unref?.();
}

async function sendChallenge(ctx, uid, { pending, reset = false } = {}) {
  const { db, kv, tg, settings, t } = ctx;
  const id = randId();
  const timeout = getTimeout(settings);
  const { question, answerIndex, kb } = makeMathChallenge(id);
  const origin = getTurnstileOrigin(settings, ctx.env);
  if (origin) {
    await kv.put(turnstileKey(id), String(uid), { expirationTtl: timeout });
    kb.push([{ text: t('verify.turnstile'), web_app: { url: `${origin}/verify/${id}` } }]);
  }
  const text = `${reset ? `${t('verify.reset')}\n\n` : ''}${t('verify.title', { question, seconds: timeout })}`;
  const result = await tg.sendMsg({ chatId: uid, text, kb });
  const verifyMsgId = result?.result?.message_id;
  if (!result?.ok || !verifyMsgId) {
    if (origin) await kv.delete(turnstileKey(id));
    return false;
  }
  await db.setVerify(uid, {
    challenge_id: id,
    answer_index: answerIndex,
    verify_msg_id: verifyMsgId,
    pending: pending || null,
    turnstile: Boolean(origin),
  }, timeout);
  scheduleTimeout(ctx, uid, id, timeout);
  return true;
}

export async function resetVerification(ctx, uid, { immediate = false } = {}) {
  const { db, kv, t } = ctx;
  const lock = await withVerificationLock(kv, uid, async () => {
    const user = await db.getUser(uid, { fresh: true });
    if (!user) return 'missing';
    const record = await db.getVerify(uid);
    await kv.put(resetKey(uid), '1');
    await db.setUserVerified(uid, false);
    await clearVerification(ctx, uid, record);
    await closeChallenge(ctx, uid, record, t('verify.replaced'));
    if (immediate && !user.is_blocked) {
      return await sendChallenge(ctx, uid, { reset: true }) ? 'sent' : 'retry';
    }
    return user.is_blocked ? 'blocked' : 'reset';
  });
  return lock.acquired ? lock.value : 'busy';
}

export async function runAfterVerification(ctx, msg, pending, forward) {
  const { db, kv, tg, settings, t } = ctx;
  const uid = msg.from.id;
  const lock = await withVerificationLock(kv, uid, async () => {
    const user = await db.getUser(uid, { fresh: true });
    if (user?.is_blocked) return true;
    const forced = await kv.get(resetKey(uid));
    if (!forced) {
      const exempt = settings.VERIFICATION_ENABLED !== 'true' || user?.is_verified
        || parseAdminIds(settings.ADMIN_IDS).includes(uid)
        || (settings.WHITELIST_ENABLED === 'true' && await db.isWhitelisted(uid));
      if (exempt) return forward();
    }
    const record = await db.getVerify(uid);
    if (record?.challenge_id && record.expires_at > Date.now()) {
      if (!record.pending) {
        const remaining = Math.max(1, Math.ceil((record.expires_at - Date.now()) / 1000));
        await db.setVerify(uid, { ...record, pending }, remaining);
      }
      await tg.sendMsg({ chatId: uid, text: t('verify.completeFirst') });
    } else {
      await clearVerification(ctx, uid, record);
      if (!await sendChallenge(ctx, uid, { pending })) {
        await tg.sendMsg({ chatId: uid, text: t('verify.retry') });
      }
    }
  });
  if (!lock.acquired) await tg.sendMsg({ chatId: uid, text: t('verify.completeFirst') });
}

export function isActiveChallenge(record, id) {
  return record?.challenge_id === id && record.expires_at > Date.now();
}

export async function finishVerification(ctx, uid, record) {
  const { db, kv, tg, t } = ctx;
  const user = await db.getUser(uid, { fresh: true });
  if (!user || user.is_blocked) return false;
  await db.setUserVerified(uid, true);
  await kv.delete(resetKey(uid));
  await clearVerification(ctx, uid, record);
  const msgId = record.verify_msg_id;
  if (msgId && !(await tg.deleteMsg({ chatId: uid, msgId }))?.ok) {
    await closeChallenge(ctx, uid, record, t('verify.success'));
  }
  await tg.sendMsg({ chatId: uid, text: t('verify.success') });
  if (record.pending) await forwardUserMessage(ctx, uid, record.pending);
  return true;
}

export async function handleVerifyAnswer(ctx, q) {
  const { db, kv, tg, settings, t } = ctx;
  const uid = q.from.id;
  const match = /^v:([a-f0-9]{24}):([0-3])$/.exec(q.data);
  if (!match || q.message?.chat.type !== 'private' || q.message.chat.id !== uid) {
    await tg.answerCb({ id: q.id, text: t('verify.expired'), alert: true });
    return;
  }
  const [, id, index] = match;
  const lock = await withVerificationLock(kv, uid, async () => {
    const record = await db.getVerify(uid);
    if (!isActiveChallenge(record, id) || record.verify_msg_id !== q.message.message_id) return 'expired';
    if (Number(index) === record.answer_index) {
      return await finishVerification(ctx, uid, record) ? 'success' : 'expired';
    }
    const left = parseBoundedInt(settings.MAX_VERIFICATION_ATTEMPTS, 3, 1, 10) - record.attempts - 1;
    if (left <= 0) {
      await clearVerification(ctx, uid, record);
      await closeChallenge(ctx, uid, record, t('verify.tooMany'));
      return 'limit';
    }
    await db.incVerify(uid);
    return left;
  });
  const result = lock.acquired ? lock.value : 'busy';
  if (result === 'success' || result === 'limit') {
    await tg.answerCb({ id: q.id });
  } else {
    const text = typeof result === 'number' ? t('verify.wrongLeft', { left: result })
      : t(result === 'busy' ? 'verify.completeFirst' : 'verify.expired');
    await tg.answerCb({ id: q.id, text, alert: true });
  }
}
