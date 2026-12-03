import { TG, esc, name } from './tg.js';
import { createBotT, getBotCommands, normalizeBotLocale } from './bot-i18n.js';
import {
  parseAdminIds,
  canUserAppeal,
  reactSentOk,
  shouldProcessMessageOnce,
  sendUserMsg,
  formatSendFailReason,
  notifySendFailure,
  getAdminRemarkInput,
  clearAdminRemarkInput,
} from './bot-utils.js';
import { buildUserHomeText, buildUserStatusText, userMainMenuKb, userMenuNavRow, buildMessageBlockedText } from './bot-keyboard.js';
import { findBlockedRuleForMessage } from './bot-filter.js';
import { applyUserRemark, sendToUserThreadOrAdminDm } from './bot-thread.js';
import { describeMessage, forwardUserMessage } from './bot-forward.js';
import { runAfterVerification, resetVerification, withVerificationLock } from './bot-verify.js';
import { handleCb } from './bot-callback.js';
import { handleAdminPrivateMsg } from './bot-admin.js';
import { logError } from './error-handler.js';

export async function setupCommands(tg, settings) {
  const { userCmds, adminCmds, topicAdminCmds } = getBotCommands(normalizeBotLocale(settings.BOT_LOCALE));
  await tg.setMyCommands({ commands: userCmds });
  await tg.setMyCommands({ commands: userCmds, scope: { type: 'all_private_chats' } });
  for (const uid of parseAdminIds(settings.ADMIN_IDS)) {
    await tg.setMyCommands({ commands: adminCmds, scope: { type: 'chat', chat_id: uid } });
  }
  const groupId = parseInt(settings.FORUM_GROUP_ID, 10);
  if (groupId && topicAdminCmds?.length) {
    await tg.setMyCommands({
      commands: topicAdminCmds,
      scope: { type: 'chat_administrators', chat_id: groupId },
    });
  }
}

export async function processUpdate(update, env) {
  if (!env?.KV) { console.error('KV not bound'); return; }
  const db = env._db;
  try {
    const settings = await db.getAllSettings();
    if (!settings.BOT_TOKEN) { console.error('BOT_TOKEN missing'); return; }
    if (!settings.FORUM_GROUP_ID) { console.error('FORUM_GROUP_ID missing'); return; }
    const locale = normalizeBotLocale(settings.BOT_LOCALE);
    const t = createBotT(locale);
    const tg = new TG(settings.BOT_TOKEN);
    const ctx = { tg, db, kv: env.KV, settings, env: env.env, t, waitUntil: env.waitUntil };
    if (update.message) await handleMsg(update.message, ctx);
    else if (update.callback_query) await handleCb(update.callback_query, ctx);
  } catch (e) { logError('BOT', 'processUpdate', e); }
}

// ── 消息处理器 ────────────────────────────────────────────────────────────────
async function handleMsg(msg, ctx) {
  const { tg, db, kv, settings, t, waitUntil } = ctx;
  if (!msg) return;
  const user = msg.from;
  if (!user || user.is_bot || msg.web_app_data) return;

  const groupId = parseInt(settings.FORUM_GROUP_ID, 10);
  const adminIds = parseAdminIds(settings.ADMIN_IDS);

  // ── 群组话题：管理员 → 用户消息转发 ─────────────────────────────────────
  if (adminIds.includes(user.id) && /^\/chatid(?:@\w+)?\s*$/i.test(msg.text || '')) {
    await tg.sendMsg({ chatId: msg.chat.id, threadId: msg.message_thread_id, text: `<code>${msg.chat.id}</code>` });
    return;
  }

  if (msg.chat.id === groupId && msg.is_topic_message) {
    if (!adminIds.includes(user.id)) return;
    const threadId = msg.message_thread_id;
    const replyTopic = text => tg.sendMsg({ chatId: msg.chat.id, threadId, text, replyToMsgId: msg.message_id });

    if (msg.text?.startsWith('/')) {
      const trimmed = msg.text.trim();
      const head = trimmed.split(/\s+/)[0];
      const cmd = head.slice(1).split('@')[0].toLowerCase();
      const tail = trimmed.slice(head.length).trim();

      if (cmd === 'remark' || cmd === 'note' || cmd === 'delremark' || cmd === 'unremark' || cmd === 'clearremark') {
        await clearAdminRemarkInput(kv, user.id, msg.chat.id, threadId);
        const target = await db.getUserByThread(threadId);
        if (!target) {
          await replyTopic(t('remark.noTopicUser'));
          return;
        }
        if (cmd === 'delremark' || cmd === 'unremark' || cmd === 'clearremark' || tail.toLowerCase() === 'clear' || tail === '-') {
          const outcome = await applyUserRemark({ tg, db, kv, groupId, uid: target.user_id, rawRemark: '', t });
          await replyTopic(outcome.text);
          return;
        }
        if (!tail) {
          await replyTopic(t('remark.usageTopic', {
            remark: target.remark ? esc(target.remark) : t('list.none'),
          }));
          return;
        }
        const outcome = await applyUserRemark({ tg, db, kv, groupId, uid: target.user_id, rawRemark: tail, t });
        await replyTopic(outcome.text);
        return;
      }

      if (cmd === 'cancel' || cmd === 'clear') {
        const pendingRemark = await getAdminRemarkInput(kv, user.id, msg.chat.id, threadId);
        if (pendingRemark) {
          await clearAdminRemarkInput(kv, user.id, msg.chat.id, threadId);
          if (cmd === 'cancel') {
            await replyTopic(t('remark.canceled'));
          } else {
            const outcome = await applyUserRemark({
              tg, db, kv, groupId, uid: pendingRemark.uid, rawRemark: '', t, cardRef: pendingRemark.cardRef,
            });
            await replyTopic(outcome.text);
          }
          return;
        }
      }

      await clearAdminRemarkInput(kv, user.id, msg.chat.id, threadId);
      return;
    }

    const pendingRemark = await getAdminRemarkInput(kv, user.id, msg.chat.id, threadId);
    if (pendingRemark) {
      if (!msg.text) {
        await replyTopic(t('remark.promptTextOnly'));
        return;
      }
      await clearAdminRemarkInput(kv, user.id, msg.chat.id, threadId);
      const outcome = await applyUserRemark({
        tg, db, kv, groupId, uid: pendingRemark.uid, rawRemark: msg.text, t, cardRef: pendingRemark.cardRef,
      });
      await replyTopic(outcome.text);
      return;
    }

    const target = await db.getUserByThread(threadId);
    if (!target) return;

    const blockedRule = findBlockedRuleForMessage(settings, msg);
    if (blockedRule) {
      await tg.sendMsg({
        chatId: msg.chat.id,
        threadId,
        text: buildMessageBlockedText(blockedRule, t),
      }).catch(() => {});
      return;
    }

    const shouldForward = await shouldProcessMessageOnce(kv, 'admin-topic-forward', msg.chat.id, msg.message_id);
    if (!shouldForward) return;

    const forwardRes = await tg.copyMsg({ chatId: target.user_id, fromChatId: msg.chat.id, msgId: msg.message_id });
    if (!forwardRes?.ok) {
      console.error('admin topic forward failed:', forwardRes);
      await notifySendFailure({
        tg,
        chatId: msg.chat.id,
        threadId,
        msgId: msg.message_id,
        text: t('admin.sendFail', { reason: formatSendFailReason(forwardRes, t) }),
      });
      return;
    }

    await reactSentOk({ tg, chatId: msg.chat.id, msgId: msg.message_id });

    const outgoing = describeMessage(msg, t);
    const recordTask = db.addMsg({
      userId: target.user_id, direction: 'outgoing', content: outgoing.content,
      messageType: outgoing.type, telegramMessageId: msg.message_id,
    }).catch(e => console.error('record admin topic msg failed:', e));
    if (waitUntil) waitUntil(recordTask);
    else await recordTask;
    return;
  }

  if (msg.chat.type !== 'private') return;

  const saved = await withVerificationLock(kv, user.id, async () => {
    await db.upsertUser({
      user_id: user.id, username: user.username,
      first_name: user.first_name, last_name: user.last_name, language_code: user.language_code,
    });
  });
  if (!saved.acquired) {
    await tg.sendMsg({ chatId: user.id, text: t('verify.retry') });
    return;
  }

  const isAdmin = adminIds.includes(user.id);
  const [command = '', argument = ''] = (msg.text || '').trim().split(/\s+/);
  if (command.split('@')[0].toLowerCase() === '/reset') {
    if (argument && (!isAdmin || !/^\d{1,16}$/.test(argument) || !Number.isSafeInteger(Number(argument)) || Number(argument) < 1)) {
      await tg.sendMsg({ chatId: user.id, text: t('verify.resetUsage') });
      return;
    }
    if (!await shouldProcessMessageOnce(kv, 'reset', user.id, msg.message_id)) return;
    const target = argument ? Number(argument) : user.id;
    const result = await resetVerification(ctx, target, { immediate: target === user.id });
    if (result !== 'sent') {
      await tg.sendMsg({ chatId: user.id, text: t(`verify.resetResult.${result}`, { uid: target }) });
    }
    return;
  }

  if (isAdmin) {
    await handleAdminPrivateMsg(msg, user, { ...ctx, groupId });
    return;
  }

  // ── 指令过滤 ─────────────────────────────────────────────────────────────
  if (msg.text?.startsWith('/')) {
    const [cmdFull] = msg.text.split(' ');
    const cmd = cmdFull.split('@')[0].slice(1).toLowerCase();

    if (cmd === 'start') {
      await sendUserMsg({ tg, settings, waitUntil, chatId: user.id, text: buildUserHomeText(settings, t), kb: userMainMenuKb(t) });
      return;
    }
    if (cmd === 'help') {
      await sendUserMsg({ tg, settings, waitUntil, chatId: user.id, text: t('user.helpText'), kb: [userMenuNavRow(t)] });
      return;
    }
    if (cmd === 'status') {
      const u = await db.getUser(user.id);
      await sendUserMsg({ tg, settings, waitUntil, chatId: user.id, text: buildUserStatusText(u, t), kb: [userMenuNavRow(t)] });
      return;
    }
    if (settings.BOT_COMMAND_FILTER === 'true') return;
  }

  // ── 封禁检查 ─────────────────────────────────────────────────────────────
  const dbUser = await db.getUser(user.id);
  if (dbUser?.is_blocked) {
    const isPermanentBlock = Boolean(dbUser.is_permanent_block);
    const canAppealUser = canUserAppeal(dbUser, settings);
    const pendingAppeal = await kv.get(`pending_appeal:${user.id}`);

    if (!canAppealUser && pendingAppeal) {
      await kv.delete(`pending_appeal:${user.id}`).catch(() => {});
    }

    if (canAppealUser && pendingAppeal && msg.text && !msg.text.startsWith('/')) {
      const appealText = msg.text.trim();
      if (appealText) {
        const who = `${name(user)} (${user.id})`;
        const text = t('appeal.title', { who: esc(who), content: esc(appealText) });
        const kb = [[
          { text: t('appeal.approve'), callback_data: `apu:${user.id}` },
          { text: t('appeal.reject'), callback_data: `apr:${user.id}` },
        ]];

        const delivery = await sendToUserThreadOrAdminDm({
          tg, db, settings, waitUntil, groupId, adminIds,
          userId: user.id, text, kb,
        });
        await kv.delete(`pending_appeal:${user.id}`).catch(() => {});

        if (delivery.sent) {
          await tg.sendMsg({ chatId: user.id, text: t('appeal.submitted') });
        } else {
          await tg.sendMsg({ chatId: user.id, text: t('appeal.submitFail') });
        }
      }
      return;
    }

    if (isPermanentBlock) {
      await tg.sendMsg({ chatId: user.id, text: t('appeal.blockedPermanent') });
    } else if (canAppealUser) {
      await sendUserMsg({
        tg, settings, waitUntil, chatId: user.id,
        text: t('appeal.blockedCan'),
        kb: [[{ text: t('appeal.start'), callback_data: 'appeal:start' }]],
      });
    } else {
      await tg.sendMsg({ chatId: user.id, text: t('appeal.blocked') });
    }
    return;
  }

  const blockedRule = findBlockedRuleForMessage(settings, msg);
  if (blockedRule) {
    await sendUserMsg({ tg, settings, waitUntil, chatId: user.id, text: buildMessageBlockedText(blockedRule, t) });
    return;
  }

  const pending = describeMessage(msg, t);
  await runAfterVerification(ctx, msg, pending, () => forwardUserMessage(ctx, user.id, pending));
}
