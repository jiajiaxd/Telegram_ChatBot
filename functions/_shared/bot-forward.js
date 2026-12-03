import { getOrCreateThread } from './bot-thread.js';
import { reactSentOk, shouldProcessMessageOnce } from './bot-utils.js';
import { extractFileId, msgType, packMediaContent } from './tg.js';

export function describeMessage(msg, t) {
  const type = msgType(msg);
  const fileId = extractFileId(msg);
  const content = fileId && type !== 'text' ? packMediaContent(fileId, msg.caption || '')
    : msg.text || msg.caption || t('content.media');
  return { msgId: msg.message_id, type, content };
}

export async function forwardUserMessage({ tg, db, kv, settings, t }, uid, { msgId, type, content }) {
  const chatId = Number(settings.FORUM_GROUP_ID);
  if (!chatId) {
    await tg.sendMsg({ chatId: uid, text: t('badConfig') });
    return;
  }
  if (!await shouldProcessMessageOnce(kv, 'user-to-admin-thread', uid, msgId)) return;
  const user = await db.getUser(uid, { fresh: true });
  if (!user || user.is_blocked) return;
  let threadId = await getOrCreateThread(tg, db, user, chatId, kv, t);
  let result = threadId && await tg.copyMsg({ chatId, fromChatId: uid, msgId, threadId });
  if (threadId && !result?.ok) {
    await db.clearUserThread(uid);
    threadId = await getOrCreateThread(tg, db, user, chatId, kv, t);
    result = threadId && await tg.copyMsg({ chatId, fromChatId: uid, msgId, threadId });
  }
  if (!result?.ok) {
    await tg.sendMsg({ chatId: uid, text: t('sendFail') });
    return;
  }
  await db.addMsg({ userId: uid, direction: 'incoming', content, messageType: type, telegramMessageId: msgId })
    .catch(e => console.error('[bot] store forwarded message:', e));
  await reactSentOk({ tg, chatId: uid, msgId });
  await tg.sendMsg({ chatId: uid, text: t('sentToAdmin') });
}
