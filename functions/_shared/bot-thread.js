// functions/_shared/bot-thread.js
// 话题管理
import { esc, name } from './tg.js';
import {
  MAX_USER_REMARK_LENGTH,
  formatSendFailReason,
  normalizeRemark,
  withUserLock,
} from './bot-utils.js';
import { fullUserKb, buildCardText } from './bot-keyboard.js';

export function buildTopicName(user, t) {
  const uid = user?.id ?? user?.user_id;
  const remark = normalizeRemark(user?.remark);
  const baseTopicName = remark || name(user) || t('thread.userTopic', { id: uid });
  const suffix = ` [${uid}]`;
  const maxPrefixLen = Math.max(1, 128 - suffix.length);
  return `${baseTopicName.slice(0, maxPrefixLen)}${suffix}`.slice(0, 128);
}

export async function syncUserTopicName({ tg, groupId, user, t }) {
  const topicName = buildTopicName(user, t);
  if (!groupId || !user?.thread_id) {
    return { synced: false, skipped: true, topicName };
  }
  const res = await tg.editForumTopic({ chatId: groupId, threadId: user.thread_id, name: topicName });
  if (res?.ok || (res?.error_code === 400 && /TOPIC_NOT_MODIFIED/i.test(res?.description || ''))) {
    return { synced: true, skipped: false, topicName };
  }
  console.warn('[bot] editForumTopic failed', { groupId, threadId: user.thread_id, topicName, res });
  return { synced: false, skipped: false, topicName, error: res };
}

async function refreshStoredCard({ tg, chatId, msgId, isMedia, user, t }) {
  if (!chatId || !msgId || !user) return;
  const kb = fullUserKb(user.user_id, user, t);
  const text = buildCardText(user, user, t);
  if (isMedia) {
    await tg.editCaption({ chatId, msgId, caption: text, kb }).catch(() => {});
  } else {
    await tg.editText({ chatId, msgId, text, kb }).catch(() => {});
  }
}

export async function applyUserRemark({ tg, db, kv, groupId, uid, rawRemark, t, cardRef = null }) {
  const normalized = normalizeRemark(rawRemark);
  if (normalized.length > MAX_USER_REMARK_LENGTH) {
    return { ok: false, text: t('remark.tooLong', { max: MAX_USER_REMARK_LENGTH }) };
  }

  const updated = await db.setUserRemark(uid, normalized || null);
  if (!updated) {
    return { ok: false, text: t('admin.userNotFound') };
  }

  const sync = await syncUserTopicName({ tg, groupId, user: updated, t });

  if (cardRef?.chatId && cardRef?.msgId) {
    await refreshStoredCard({
      tg,
      chatId: cardRef.chatId,
      msgId: cardRef.msgId,
      isMedia: Boolean(cardRef.isMedia),
      user: updated,
      t,
    });
  }

  if (kv && groupId && updated.thread_id) {
    const rawCard = await kv.get(`card_msg:${uid}:${updated.thread_id}`).catch(() => null);
    if (rawCard) {
      try {
        const stored = JSON.parse(rawCard);
        const alreadyUpdated = cardRef && cardRef.chatId === groupId && cardRef.msgId === stored.msgId;
        if (stored?.msgId && !alreadyUpdated) {
          await refreshStoredCard({
            tg,
            chatId: groupId,
            msgId: stored.msgId,
            isMedia: Boolean(stored.isMedia),
            user: updated,
            t,
          });
        }
      } catch {}
    }
  }

  const escapedRemark = esc(normalized);
  const escapedTopicName = esc(sync.topicName);
  if (normalized) {
    if (sync.skipped) {
      return { ok: true, user: updated, sync, text: t('remark.savedNoTopic', { remark: escapedRemark }) };
    }
    if (sync.synced) {
      return { ok: true, user: updated, sync, text: t('remark.saved', { remark: escapedRemark, topicName: escapedTopicName }) };
    }
    return {
      ok: true,
      user: updated,
      sync,
      text: t('remark.savedRenameFail', { remark: escapedRemark, reason: formatSendFailReason(sync.error, t) }),
    };
  }

  if (sync.skipped) {
    return { ok: true, user: updated, sync, text: t('remark.clearedNoTopic') };
  }
  if (sync.synced) {
    return { ok: true, user: updated, sync, text: t('remark.cleared', { topicName: escapedTopicName }) };
  }
  return {
    ok: true,
    user: updated,
    sync,
    text: t('remark.clearedRenameFail', { reason: formatSendFailReason(sync.error, t) }),
  };
}

export async function getOrCreateThread(tg, db, user, groupId, kv, t, { missingThreadId } = {}) {
  if (user && user.user_id != null && user.id == null) {
    user = { ...user, id: user.user_id };
  }
  if (!user || user.id == null) {
    console.error('getOrCreateThread: invalid user', user?.id, user?.user_id);
    return null;
  }

  const reusable = record => record?.thread_id && record.thread_id !== missingThreadId;
  const existing = await db.getUser(user.id, { fresh: true });
  if (reusable(existing)) return existing.thread_id;

  const result = await withUserLock(
    kv,
    `thread:${user.id}`,
    async () => {
      const current = await db.getUser(user.id, { fresh: true });
      if (!current) return null;
      if (reusable(current)) return current.thread_id;

      const topicName = buildTopicName({ ...user, ...current, id: user.id }, t);
      const res = await tg.createTopic({ chatId: groupId, name: topicName });
      if (!res.ok) { console.error('createTopic failed:', res); return null; }
      const tid = res.result.message_thread_id;
      if (current.thread_id) await db.clearUserThread(user.id);
      await db.setUserThread(user.id, tid);
      await sendCard(tg, db, kv, user, groupId, tid, t);
      return tid;
    },
    { ttlSeconds: 30, retries: 5, waitMs: 200 },
  );

  if (!result.acquired) {
    const fallback = await db.getUser(user.id, { fresh: true });
    return reusable(fallback) ? fallback.thread_id : null;
  }

  return result.value;
}

async function sendCard(tg, db, kv, user, groupId, tid, t) {
  const u = await db.getUser(user.id);
  const kb = fullUserKb(user.id, u, t);
  const text = buildCardText(user, u, t);

  const pinCardMessage = async (msgId, isMedia) => {
    if (!msgId) return;
    if (kv) {
      await kv.put(`card_msg:${user.id}:${tid}`, JSON.stringify({ msgId, isMedia })).catch(() => {});
    }
    await tg.pinChatMessage({ chatId: groupId, msgId, disableNotification: true }).catch((e) => {
      console.error('pin topic card failed:', e);
    });
  };

  try {
    const photos = await tg.getUserProfilePhotos({ userId: user.id, limit: 1 });
    if (photos.ok && photos.result.total_count > 0) {
      const fileId = photos.result.photos[0][0].file_id;
      const r = await tg.sendPhoto({ chatId: groupId, fileId, caption: text, threadId: tid, kb });
      if (r.ok) {
        await pinCardMessage(r.result?.message_id, true);
        return;
      }
    }
  } catch {}

  const r = await tg.sendMsg({ chatId: groupId, text, threadId: tid, kb });
  if (r?.ok) await pinCardMessage(r.result?.message_id, false);
}

async function sendToUserThreadOrAdminDm({ tg, db, settings, waitUntil, groupId, adminIds, userId, text, kb }) {
  const u = await db.getUser(userId);
  const tid = u?.thread_id;

  if (groupId && !isNaN(groupId) && tid) {
    const r = await tg.sendMsg({ chatId: groupId, threadId: tid, text, kb }).catch(() => null);
    if (r?.ok) return { sent: true, via: 'thread' };
  }

  let dmCount = 0;
  for (const aid of adminIds) {
    const r = await tg.sendMsg({ chatId: aid, text, kb }).catch(() => null);
    if (r?.ok) dmCount++;
  }
  return { sent: dmCount > 0, via: dmCount > 0 ? 'admin_dm' : 'none' };
}

export { sendToUserThreadOrAdminDm };
