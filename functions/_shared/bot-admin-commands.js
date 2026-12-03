import { DEFAULT_SETTINGS } from './db-settings.js';
import { getAuditLogs, logAuditAction } from './audit-log.js';
import { buildDetailText, fullUserKb } from './bot-keyboard.js';
import { describeMessage } from './bot-forward.js';
import { findBlockedRuleForMessage } from './bot-filter.js';
import {
  parseStrictInt,
  fmtUtc8,
  parseAdminIds,
  shouldProcessMessageOnce,
  formatSendFailReason,
} from './bot-utils.js';
import { esc, name } from './tg.js';
import { handleDataCommand } from './bot-admin-data.js';

const booleanSettings = new Set([
  'VERIFICATION_ENABLED', 'TURNSTILE_FALLBACK_ENABLED', 'AUTO_UNBLOCK_ENABLED',
  'WHITELIST_ENABLED', 'BOT_COMMAND_FILTER', 'ADMIN_NOTIFY_ENABLED',
  'INLINE_KB_MSG_DELETE_ENABLED', 'WELCOME_ENABLED', 'ZALGO_FILTER_ENABLED',
]);
const numericSettings = {
  VERIFICATION_TIMEOUT: [60, 900],
  MAX_VERIFICATION_ATTEMPTS: [1, 10],
  INLINE_KB_MSG_DELETE_SECONDS: [0, 25],
  USER_MSG_DELETE_SECONDS: [0, 600],
};
const editableSettings = [
  ...booleanSettings, ...Object.keys(numericSettings), 'WELCOME_MESSAGE', 'BOT_LOCALE', 'ADMIN_IDS', 'FORUM_GROUP_ID',
];

async function updateSetting(ctx, uid, key, value) {
  const { db, kv, tg, t } = ctx;
  if (!editableSettings.includes(key)) return null;
  if (booleanSettings.has(key) && !['true', 'false'].includes(value)) return null;
  if (Object.hasOwn(numericSettings, key)) {
    const number = parseStrictInt(value);
    const [min, max] = numericSettings[key];
    if (number === null || number < min || number > max) return null;
  }
  if (key === 'WELCOME_MESSAGE') {
    if (!value || value.length > 700) return null;
    value = esc(value);
  }
  if (key === 'BOT_LOCALE' && !['zh-hans', 'zh-hant', 'en'].includes(value)) return null;
  if (key === 'FORUM_GROUP_ID') {
    if (!/^-100\d+$/.test(value)) return null;
    const result = await tg.getChat(value);
    if (!result.ok || !result.result?.is_forum) return null;
    const previous = await db.getSetting(key);
    if (previous !== value) {
      for (const user of await db.getAllUsersRaw()) {
        if (user.thread_id) await db.clearUserThread(user.user_id);
      }
    }
  }
  let removedAdmins = [];
  if (key === 'ADMIN_IDS') {
    if (!/^\d+(?:\s*,\s*\d+)*$/.test(value)) return null;
    const ids = [...new Set(parseAdminIds(value))];
    if (!ids.includes(uid) || ids.some(id => !Number.isSafeInteger(id))) return null;
    removedAdmins = parseAdminIds(await db.getSetting(key)).filter(id => !ids.includes(id));
    value = ids.join(',');
  }
  await db.setSetting(key, value);
  for (const userId of removedAdmins) {
    await tg.deleteMyCommands({ scope: { type: 'chat', chat_id: userId } });
  }
  await logAuditAction(db, kv, 'settings.save', uid, { key });
  return t('ops.saved', { key });
}

export async function handleAdminCommand(msg, ctx) {
  if (!msg.text?.startsWith('/')) return false;
  const { tg, db, kv, settings, t } = ctx;
  const chatId = msg.from.id;
  const [head, ...args] = msg.text.trim().split(/\s+/);
  const command = head.slice(1).split('@')[0].toLowerCase();
  const tail = msg.text.slice(head.length).trim();
  const uid = Number(args[0]);
  const send = (text, kb) => tg.sendMsg({ chatId, text, kb });
  const page = Math.max(1, Math.min(10000, parseInt(args[0], 10) || 1));

  if (command === 'settings') {
    const text = editableSettings.map(key => {
      const value = settings[key] ?? DEFAULT_SETTINGS[key];
      return `<code>${key}</code>  ${esc(String(value).slice(0, 180))}`;
    }).join('\n');
    await send(`${t('ops.settings')}\n\n${text}`);
  } else if (command === 'set') {
    const key = args[0]?.toUpperCase();
    const value = tail.slice(args[0]?.length || 0).trim();
    const result = await updateSetting(ctx, chatId, key, value);
    if (result && ['BOT_LOCALE', 'ADMIN_IDS', 'FORUM_GROUP_ID'].includes(key)) {
      const { setupCommands } = await import('./bot.js');
      await setupCommands(tg, await db.getAllSettings());
    }
    await send(result || t('ops.invalidSetting'));
  } else if (command === 'status') {
    const user = await db.getUser(chatId);
    await send(buildDetailText(user, await db.isWhitelisted(chatId), t));
  } else if (command === 'search' || command === 'conversations') {
    if (command === 'search' && !tail) { await send(t('ops.searchUsage')); return true; }
    const users = command === 'search' ? await db.searchUsers(tail, 10) : await db.getRecentConvs(10);
    const lines = users.map(user =>
      `<code>${user.user_id}</code> ${esc(name(user))}${user.remark ? ` (${esc(user.remark)})` : ''}${user.last_at ? ` · ${fmtUtc8(user.last_at)}` : ''}`);
    const kb = users.map(user => [{
      text: (user.remark || name(user)).slice(0, 40) || String(user.user_id),
      callback_data: command === 'search' ? `ui:${user.user_id}` : `ml:${user.user_id}:1`,
    }]);
    await send(lines.join('\n') || t('list.none'), kb);
  } else if (command === 'whitelist') {
    const { users, total } = await db.getWhitelist(page, 10);
    const rows = users.map(user => `<code>${user.user_id}</code> ${esc(name(user))} ${esc(String(user.reason || '').slice(0, 160))}`);
    await send(`${t('ops.whitelist', { page, total })}\n\n${rows.join('\n') || t('list.none')}`);
  } else if (command === 'history') {
    const user = Number.isSafeInteger(uid) && uid > 0 && await db.getUser(uid);
    if (!user) { await send(t('admin.userNotFound')); return true; }
    await send(buildDetailText(user, await db.isWhitelisted(uid), t), fullUserKb(uid, user, t));
  } else if (command === 'send') {
    if (!Number.isSafeInteger(uid) || uid < 1 || !await db.getUser(uid)) {
      await send(t('ops.sendUsage'));
      return true;
    }
    const text = tail.slice(args[0].length).trim();
    const source = msg.reply_to_message;
    if (!text && !source) { await send(t('ops.sendUsage')); return true; }
    if (!await shouldProcessMessageOnce(kv, 'admin-direct-send', chatId, msg.message_id)) return true;
    const message = text ? { type: 'text', content: text } : describeMessage(source, t);
    if (findBlockedRuleForMessage(settings, text ? { text } : source)) {
      await send(t('filter.blocked'));
      return true;
    }
    const result = text ? await tg.sendMsg({ chatId: uid, text, parseMode: null })
      : await tg.copyMsg({ chatId: uid, fromChatId: chatId, msgId: source.message_id });
    if (result.ok) {
      await db.addMsg({
        userId: uid, direction: 'outgoing', messageType: message.type,
        content: message.content, telegramMessageId: result.result?.message_id,
      });
      await send(t('ops.sent'));
    } else {
      await send(t('admin.sendFail', { reason: formatSendFailReason(result, t) }));
    }
  } else if (command === 'audit') {
    const entries = await getAuditLogs(kv, 10);
    const lines = entries.map(entry => `${fmtUtc8(entry.timestamp)}  <code>${entry.adminId}</code>  ${esc(entry.action)}\n${esc(JSON.stringify(entry.details || {}).slice(0, 150))}`);
    await send(lines.join('\n') || t('list.none'));
  } else if (command === 'webhook') {
    const info = await tg.call('getWebhookInfo');
    await send(info.ok ? `${esc(info.result.url || t('list.none'))}\n${t('ops.pending', { count: info.result.pending_update_count || 0 })}`
      : t('ops.failed'));
  } else {
    return handleDataCommand(command, args, msg, ctx);
  }
  return true;
}
