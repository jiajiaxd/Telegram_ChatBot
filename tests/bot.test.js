import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { DB } from '../functions/_shared/db.js';
import { TG } from '../functions/_shared/tg.js';
import { makeMathChallenge } from '../functions/_shared/bot-verify.js';
import { LocalKV } from '../server/bindings/kv.js';
import { onRequestPost } from '../functions/webhook.js';
import { onRequest as verify } from '../functions/verify/[id].js';

const uid = 1234567;
const adminUid = 9990001;
const groupId = -1001234567;
const origin = 'https://verify.example.org';
const settings = {
  BOT_TOKEN: 'test-token',
  FORUM_GROUP_ID: String(groupId),
  ADMIN_IDS: String(adminUid),
  WEBHOOK_SECRET: 'test-secret',
  WHITELIST_ENABLED: 'true',
  TURNSTILE_FALLBACK_ENABLED: 'true',
};

function signMiniApp(userId, age = 0) {
  const data = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000) - age),
    query_id: 'fixture',
    signature: 'fixture-signature',
    user: JSON.stringify({ id: userId, first_name: 'Test' }),
  });
  const secret = createHmac('sha256', 'WebAppData').update(settings.BOT_TOKEN).digest();
  const check = [...data].map(([name, value]) => `${name}=${value}`).join('\n');
  data.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return data.toString();
}

const parseBold = text => Number(text.normalize('NFKC'));

function checkMath(question, buttons, answer) {
  const [, lhs, op, rhs] = /<b>([𝟎-𝟗]+) (🇨🇭|🇧🇼|🇯🇲) ([𝟎-𝟗]+) 🟰 ❓<\/b>/u.exec(question);
  const a = parseBold(lhs);
  const b = parseBold(rhs);
  const results = [a + b, a - b, a * b, a / b];
  assert.equal(Number.isInteger(a / b), true);
  assert.equal(new Set(results).size, 4);
  assert.equal(buttons.length, 4);
  assert.ok(buttons.every(button => /^[𝟎-𝟗]+$/u.test(button.text)));
  assert.deepEqual(buttons.map(button => parseBold(button.text)).sort((m, n) => m - n), results.sort((m, n) => m - n));
  assert.equal(parseBold(buttons[answer].text), { '🇨🇭': a + b, '🇧🇼': a - b, '🇯🇲': a * b }[op]);
}

test('each arithmetic challenge presents the four results for the same operands', () => {
  for (let i = 0; i < 300; i++) {
    const { question, kb, answerIndex } = makeMathChallenge('fixture');
    checkMath(question, kb[0], answerIndex);
  }
});

async function fixture(t, fallback = true) {
  const previous = process.env.KV_PERSIST;
  process.env.KV_PERSIST = 'false';
  const kv = new LocalKV();
  if (previous === undefined) delete process.env.KV_PERSIST;
  else process.env.KV_PERSIST = previous;
  const env = {
    KV: kv,
    TURNSTILE_HOSTNAME: 'verify.example.org',
    TURNSTILE_SITE_KEY: 'public-site-key',
    TURNSTILE_SECRET_KEY: 'private-secret-key',
  };
  const db = () => new DB(kv);
  for (const [key, value] of Object.entries(settings)) await db().setSetting(key, value);
  if (!fallback) await db().setSetting('TURNSTILE_FALLBACK_ENABLED', 'false');

  let nextId = 100;
  const calls = [];
  const sleeps = [];
  let result = {};
  let copyMessage;
  let methodHandlers = {};
  t.mock.method(TG, 'sleep', async ms => { sleeps.push(ms); });
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      assert.equal(opts.body.get('secret'), env.TURNSTILE_SECRET_KEY);
      return Response.json(result);
    }
    const method = new URL(url).pathname.split('/').at(-1);
    const body = JSON.parse(opts.body);
    calls.push({ method, body });
    if (methodHandlers[method]) return methodHandlers[method](body);
    if (method === 'copyMessage' && copyMessage) return copyMessage(body);
    if (method === 'createForumTopic') return Response.json({ ok: true, result: { message_thread_id: 2 } });
    if (method === 'getUserProfilePhotos') return Response.json({ ok: true, result: { total_count: 0 } });
    return Response.json({ ok: true, result: { message_id: nextId++ } });
  });

  let messageId = 1;
  const from = { id: uid, first_name: 'Test' };
  const adminFrom = { id: adminUid, first_name: 'Admin' };
  const chat = { id: uid, type: 'private' };
  const adminChat = { id: adminUid, type: 'private' };
  const webhook = (update, secret = settings.WEBHOOK_SECRET) => onRequestPost({
    env,
    request: new Request(`${origin}/webhook`, {
      method: 'POST', body: JSON.stringify(update),
      headers: { 'X-Telegram-Bot-Api-Secret-Token': secret },
    }),
  });
  const message = text => webhook({ message: { message_id: messageId++, from, chat, text } });
  const adminPrivateMessage = text => webhook({ message: { message_id: messageId++, from: adminFrom, chat: adminChat, text } });
  const topicMessage = (threadId, text, extra = {}) => webhook({
    message: {
      message_id: messageId++,
      from: adminFrom,
      chat: { id: groupId, type: 'supergroup' },
      is_topic_message: true,
      message_thread_id: threadId,
      text,
      ...extra,
    },
  });
  const choose = (data, id) => webhook({ callback_query: {
    id: String(messageId++), from, data, message: { message_id: id, chat },
  } });
  const adminChoose = (data, id, { threadId = null } = {}) => webhook({
    callback_query: {
      id: String(messageId++),
      from: adminFrom,
      data,
      message: threadId
        ? { message_id: id, chat: { id: groupId, type: 'supergroup' }, is_topic_message: true, message_thread_id: threadId }
        : { message_id: id, chat: adminChat },
    },
  });
  const open = (id, token, initData = signMiniApp(uid)) => verify({
    env, params: { id },
    request: new Request(`${origin}/verify/${id}`, token
      ? { method: 'POST', body: new URLSearchParams({ 'cf-turnstile-response': token, initData }) } : undefined),
  });
  const challenge = () => db().getVerify(uid);
  return {
    kv, db, calls, sleeps, webhook, message, adminPrivateMessage, topicMessage, choose, adminChoose, open, challenge,
    setSiteverify: data => { result = data; },
    setCopyMessage: mock => { copyMessage = mock; },
    setMethodHandler: (method, mock) => {
      if (mock) methodHandlers[method] = mock;
      else delete methodHandlers[method];
    },
  };
}

test('math, reset, saved message and stale callbacks', async t => {
  const bot = await fixture(t, false);
  assert.equal((await bot.webhook({}, 'wrong')).status, 401);
  assert.equal((await bot.message('/start')).status, 200);
  assert.equal(await bot.challenge(), null);
  await bot.message('first message');
  const v = await bot.challenge();
  const prompt = bot.calls.find(call => call.body.text?.includes('🟰'));
  const rows = prompt.body.reply_markup.inline_keyboard;
  assert.equal(rows.length, 1);
  checkMath(prompt.body.text, rows[0], v.answer_index);
  assert.equal(bot.calls.filter(x => x.method === 'copyMessage').length, 0);
  await bot.choose(`v:${v.challenge_id}:${v.answer_index}`, v.verify_msg_id);
  assert.equal((await bot.db().getUser(uid)).is_verified, 1);
  assert.equal(bot.calls.find(x => x.method === 'copyMessage').body.message_id, 2);
  assert.equal((await bot.db().getMsgs(uid))[0].content, 'first message');

  await bot.db().addToWhitelist(uid, 'test', '10');
  await bot.message('/reset');
  const reset = await bot.challenge();
  assert.equal((await bot.db().getUser(uid)).is_verified, 0);
  assert.notEqual(reset.challenge_id, v.challenge_id);
  await bot.choose(`v:${v.challenge_id}:${v.answer_index}`, v.verify_msg_id);
  await bot.choose(`v:${reset.challenge_id}:${reset.answer_index}`, v.verify_msg_id);
  assert.equal((await bot.db().getUser(uid)).is_verified, 0);
  await bot.message('after reset');
  await bot.choose(`v:${reset.challenge_id}:${reset.answer_index}`, reset.verify_msg_id);
  assert.equal((await bot.db().getUser(uid)).is_verified, 1);
  assert.equal(bot.calls.filter(x => x.method === 'copyMessage').length, 2);
  assert.deepEqual(new Set((await bot.db().getMsgs(uid)).map(m => m.content)), new Set(['first message', 'after reset']));
});

test('Turnstile accepts the active challenge once and does not expose the secret', async t => {
  const bot = await fixture(t);
  await bot.message('/reset');
  const v = await bot.challenge();
  const prompt = bot.calls.find(call => call.body.text?.includes('🟰'));
  const [button] = prompt.body.reply_markup.inline_keyboard[1];
  assert.deepEqual(button.web_app, { url: `${origin}/verify/${v.challenge_id}` });
  assert.equal(button.url, undefined);
  const response = await bot.open(v.challenge_id);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /https:\/\/challenges.cloudflare.com\/turnstile\/v0\/api.js/);
  assert.match(html, /https:\/\/telegram.org\/js\/telegram-web-app.js/);
  assert.match(html, /public-site-key/);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors https:\/\/web.telegram.org/);
  assert.equal((await bot.open(v.challenge_id, 'token', '')).status, 403);
  assert.equal((await bot.open(v.challenge_id, 'token', signMiniApp(uid + 1))).status, 403);
  assert.equal((await bot.open(v.challenge_id, 'token', signMiniApp(uid, 901))).status, 403);
  assert.equal((await bot.open(v.challenge_id, 'token', signMiniApp(uid).replace('query_id=fixture', 'query_id=changed'))).status, 403);
  assert.doesNotMatch(html, /private-secret-key/);
  const payload = { success: true, hostname: 'verify.example.org', action: 'telegram_verify', cdata: v.challenge_id };
  bot.setSiteverify({ ...payload, hostname: 'somewhere-else.example.org' });
  assert.equal((await bot.open(v.challenge_id, 'token')).status, 400);
  bot.setSiteverify({ ...payload, cdata: 'wrong-challenge' });
  assert.equal((await bot.open(v.challenge_id, 'token')).status, 400);
  bot.setSiteverify(payload);
  await bot.message('forward this after Turnstile');
  // Run the inline Mini App script with Telegram and Turnstile client stubs.
  const elements = {
    status: { dataset: {} },
    widget: { dataset: { sitekey: 'public-site-key', action: 'telegram_verify', challenge: v.challenge_id } },
    retry: { hidden: true },
  };
  let closed = false;
  let turnstileOptions;
  const miniApp = { initData: signMiniApp(uid), ready() {}, expand() {}, close() { closed = true; } };
  runInNewContext(/<script nonce="[^"]+">([\s\S]+?)<\/script>/.exec(html)[1], {
    window: {
      Telegram: { WebApp: miniApp },
      turnstile: { render(_widget, options) { turnstileOptions = options; return 'widget-id'; } },
    },
    document: {
      getElementById: id => elements[id],
      createElement: () => ({}),
      head: { append: script => script.onload() },
    },
    location: { pathname: `/verify/${v.challenge_id}` },
    URLSearchParams,
    fetch(path, { method, body }) {
      assert.equal(path, `/verify/${v.challenge_id}`);
      assert.equal(method, 'POST');
      return bot.open(v.challenge_id, body.get('cf-turnstile-response'), body.get('initData'));
    },
  });
  assert.equal(closed, false);
  await turnstileOptions.callback('token');
  assert.equal(closed, true);
  assert.equal((await bot.open(v.challenge_id, 'token')).status, 410);
  assert.equal((await bot.db().getUser(uid)).is_verified, 1);
  assert.equal((await bot.db().getMsgs(uid))[0].content, 'forward this after Turnstile');
  await bot.choose(`v:${v.challenge_id}:${v.answer_index}`, v.verify_msg_id);
  assert.equal(bot.calls.filter(x => x.method === 'copyMessage').length, 1);
});

test('wrong answer limit clears the pending message and both challenge paths', async t => {
  const bot = await fixture(t);
  await bot.message('should not be forwarded');
  const v = await bot.challenge();
  const bad = (v.answer_index + 1) % 4;
  for (let i = 0; i < 3; i++) await bot.choose(`v:${v.challenge_id}:${bad}`, v.verify_msg_id);
  assert.equal(await bot.challenge(), null);
  assert.equal((await bot.open(v.challenge_id)).status, 410);
  assert.equal(bot.calls.some(x => x.method === 'copyMessage'), false);
  await bot.message('restart challenge');
  assert.notEqual((await bot.challenge()).challenge_id, v.challenge_id);
});

test('a copy error keeps the existing topic unless Telegram reports it missing', async t => {
  const bot = await fixture(t);
  const db = bot.db();
  await db.upsertUser({ user_id: uid, first_name: 'Test' });
  await db.setUserVerified(uid, true);
  await db.setUserThread(uid, 50);

  const apiError = (code, description) => Response.json({
    ok: false, error_code: code, description,
  }, { status: code });

  for (const fail of [
    () => { throw new Error('network timeout'); },
    () => apiError(429, 'Too Many Requests: retry after 3'),
    () => apiError(400, 'Bad Request: message to copy not found'),
    () => apiError(400, 'Bad Request: TOPIC_CLOSED'),
  ]) {
    bot.setCopyMessage(fail);
    await bot.message('copy failed');
    assert.equal((await bot.db().getUser(uid)).thread_id, 50);
    assert.equal((await bot.db().getUserByThread(50)).user_id, uid);
    assert.equal(bot.calls.some(call => call.method === 'createForumTopic'), false);
  }

  bot.setCopyMessage(body => body.message_thread_id === 50
    ? apiError(400, 'Bad Request: message thread not found')
    : Response.json({ ok: true, result: { message_id: 20 } }));
  await bot.message('after topic deletion');
  assert.equal(bot.calls.filter(call => call.method === 'createForumTopic').length, 1);
  assert.equal(await bot.db().getUserByThread(50), null);
  assert.equal((await bot.db().getUser(uid)).thread_id, 2);
  assert.equal((await bot.db().getMsgs(uid))[0].content, 'after topic deletion');
});

test('TG retries 429, 5xx, and timeouts safely without retrying createForumTopic on timeout', async t => {
  const sleeps = [];
  t.mock.method(TG, 'sleep', async ms => { sleeps.push(ms); });

  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const method = new URL(url).pathname.split('/').at(-1);
    attempts += 1;
    if (method === 'copyMessage') {
      if (attempts === 1) {
        return Response.json(
          { ok: false, error_code: 429, description: 'Too Many Requests: retry after 2', parameters: { retry_after: 2 } },
          { status: 429 },
        );
      }
      if (attempts === 2) {
        return Response.json({ ok: false, error_code: 502, description: 'Bad Gateway' }, { status: 502 });
      }
      if (attempts === 3) {
        throw new Error('network timeout');
      }
      return Response.json({ ok: true, result: { message_id: 77 } });
    }
    if (method === 'createForumTopic') {
      throw new Error('request timed out');
    }
    if (method === 'sendMessage') {
      return Response.json(
        { ok: false, error_code: 429, description: 'Too Many Requests: retry after 40', parameters: { retry_after: 40 } },
        { status: 429 },
      );
    }
    return Response.json({ ok: true, result: {} });
  });

  const tg = new TG('test-token');
  const copied = await tg.copyMsg({ chatId: groupId, fromChatId: uid, msgId: 1, threadId: 50 });
  assert.equal(copied.ok, true);
  assert.equal(attempts, 4);
  assert.deepEqual(sleeps, [2200, 1500, 3000]);

  // createForumTopic must NOT retry on timeout to avoid duplicate topics
  attempts = 0;
  sleeps.length = 0;
  const topicRes = await tg.createTopic({ chatId: groupId, name: 'Test [1]' });
  assert.equal(topicRes.ok, false);
  assert.equal(topicRes.error_code, 0);
  assert.equal(attempts, 1);
  assert.deepEqual(sleeps, []);

  // retry_after above cap (25s) fails fast without sleeping
  attempts = 0;
  const capped = await tg.sendMsg({ chatId: uid, text: 'hi' });
  assert.equal(capped.ok, false);
  assert.equal(capped.error_code, 429);
  assert.equal(capped.parameters.retry_after, 40);
  assert.equal(attempts, 1);
  assert.deepEqual(sleeps, []);
});

test('senders are always notified with reaction and reply when forwarding fails', async t => {
  const bot = await fixture(t);
  const db = bot.db();
  await db.upsertUser({ user_id: uid, first_name: 'Test' });
  await db.setUserVerified(uid, true);
  await db.setUserThread(uid, 50);

  // 1. User -> Admin fails with 429 after retries
  bot.setCopyMessage(() => Response.json(
    { ok: false, error_code: 429, description: 'Too Many Requests: retry after 1', parameters: { retry_after: 1 } },
    { status: 429 },
  ));
  await bot.message('hello admin');
  const userReaction = bot.calls.find(c => c.method === 'setMessageReaction' && c.body.chat_id === uid);
  assert.equal(userReaction.body.reaction[0].emoji, '❌');
  const userNotice = bot.calls.find(c => c.method === 'sendMessage' && c.body.chat_id === uid);
  assert.equal(userNotice.body.reply_to_message_id, 1);
  assert.match(userNotice.body.text, /频繁/);

  // 2. Admin -> User in topic fails because user blocked the bot
  bot.calls.length = 0;
  bot.setCopyMessage(() => Response.json(
    { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' },
    { status: 403 },
  ));
  await bot.topicMessage(50, 'reply from admin');
  const adminReaction = bot.calls.find(c => c.method === 'setMessageReaction' && c.body.chat_id === groupId);
  assert.equal(adminReaction.body.reaction[0].emoji, '❌');
  const adminNotice = bot.calls.find(c => c.method === 'sendMessage' && c.body.chat_id === groupId);
  assert.equal(adminNotice.body.message_thread_id, 50);
  assert.equal(adminNotice.body.reply_to_message_id, 2);
  assert.match(adminNotice.body.text, /拉黑|停用/);
  assert.equal((await bot.db().getMsgs(uid)).length, 0);
});

test('user remark updates DB, renames forum topic, refreshes card, and supports search', async t => {
  const bot = await fixture(t);
  const db = bot.db();
  await db.upsertUser({ user_id: uid, first_name: 'Test' });
  await db.setUserVerified(uid, true);

  // Set remark from private chat before topic exists -> new topic uses remark automatically
  await bot.adminPrivateMessage(`/remark ${uid} 重点客户`);
  assert.equal((await bot.db().getUser(uid, { fresh: true })).remark, '重点客户');
  await bot.message('first msg');
  const createdTopic = bot.calls.find(c => c.method === 'createForumTopic');
  assert.equal(createdTopic.body.name, `重点客户 [${uid}]`);

  // Search finds user by remark
  const found = await bot.db().searchUsers('重点客户', 10);
  assert.equal(found.length, 1);
  assert.equal(found[0].user_id, uid);

  // Update remark directly inside the forum topic -> calls editForumTopic & does NOT forward to user
  bot.calls.length = 0;
  await bot.topicMessage(2, '/remark 老朋友 A');
  assert.equal((await bot.db().getUser(uid, { fresh: true })).remark, '老朋友 A');
  assert.equal(bot.calls.some(c => c.method === 'copyMessage'), false);
  const editedTopic = bot.calls.find(c => c.method === 'editForumTopic');
  assert.equal(editedTopic.body.chat_id, groupId);
  assert.equal(editedTopic.body.message_thread_id, 2);
  assert.equal(editedTopic.body.name, `老朋友 A [${uid}]`);
  const cardEdit = bot.calls.find(c => c.method === 'editMessageText' && c.body.chat_id === groupId);
  assert.match(cardEdit.body.text, /老朋友 A/);

  // Clear remark via /delremark -> restores original name [uid]
  bot.calls.length = 0;
  await bot.topicMessage(2, '/delremark');
  assert.equal((await bot.db().getUser(uid, { fresh: true })).remark, null);
  const restoredTopic = bot.calls.find(c => c.method === 'editForumTopic');
  assert.equal(restoredTopic.body.name, `Test [${uid}]`);

  // Set remark via card inline button rm:<uid> inside topic -> next text sets remark instead of forwarding
  bot.calls.length = 0;
  await bot.adminChoose(`rm:${uid}`, 100, { threadId: 2 });
  await bot.topicMessage(2, '按钮备注');
  assert.equal((await bot.db().getUser(uid, { fresh: true })).remark, '按钮备注');
  assert.equal(bot.calls.some(c => c.method === 'copyMessage'), false);
  const btnEditedTopic = bot.calls.find(c => c.method === 'editForumTopic');
  assert.equal(btnEditedTopic.body.name, `按钮备注 [${uid}]`);

  // If editForumTopic fails, remark is still saved and admin is informed
  bot.calls.length = 0;
  bot.setMethodHandler('editForumTopic', () => Response.json(
    { ok: false, error_code: 400, description: 'Bad Request: not enough rights to manage forum topics' },
    { status: 400 },
  ));
  await bot.topicMessage(2, '/remark 无权限测试');
  assert.equal((await bot.db().getUser(uid, { fresh: true })).remark, '无权限测试');
  const warnMsg = bot.calls.find(c => c.method === 'sendMessage' && c.body.chat_id === groupId);
  assert.match(warnMsg.body.text, /修改话题名称失败/);
});
