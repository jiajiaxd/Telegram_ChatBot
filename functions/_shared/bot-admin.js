// functions/_shared/bot-admin.js
// 管理员私聊消息处理
import {
  parseAdminIds, parseStrictInt,
  getAdminNumericInput, clearAdminNumericInput,
  getAdminNumericFieldConfig,
  getAdminRemarkInput, clearAdminRemarkInput,
  shouldProcessMessageOnce,
  formatSendFailReason,
  notifySendFailure,
} from './bot-utils.js';
import {
  buildAdminHomeText, adminMainMenuKb, fullUserKb,
  buildDetailText, buildMessageFilterManageText, buildMessageFilterManageKb,
  buildMessageFilterInputPrompt, getLocalizedMessageFilterRuleLabel,
  buildAdminNumericPromptText,
} from './bot-keyboard.js';
import {
  addMessageFilterRule, removeMessageFilterRule,
  parseMessageFilterInput,
  getAdminFilterInput, clearAdminFilterInput,
} from './bot-filter.js';
import { applyUserRemark, getOrCreateThread } from './bot-thread.js';
import { sendUserMsg } from './bot-utils.js';
import { runAfterVerification } from './bot-verify.js';
import { describeMessage } from './bot-forward.js';
import { handleAdminCommand } from './bot-admin-commands.js';
import { logError } from './error-handler.js';
import { esc } from './tg.js';

async function handleAdminPrivateMsg(msg, user, ctx) {
  const { tg, db, kv, settings, groupId, t, waitUntil } = ctx;
  if (await handleAdminCommand(msg, ctx)) return;
  const protectedAdminIds = new Set(parseAdminIds(settings.ADMIN_IDS).map(Number));

  const sendPanel = async () => {
    const s = await db.getStats();
    const latest = await db.getAllSettings();
    await sendUserMsg({
      tg, settings: latest, waitUntil, chatId: user.id,
      text: buildAdminHomeText(s, t), kb: adminMainMenuKb(t),
    });
  };

  const pendingRemark = await getAdminRemarkInput(kv, user.id, user.id, 0);
  if (pendingRemark) {
    const trimmed = (msg.text || '').trim();
    if (trimmed === '/cancel') {
      await clearAdminRemarkInput(kv, user.id, user.id, 0);
      await tg.sendMsg({ chatId: user.id, text: t('remark.canceled') });
      return;
    }
    if (trimmed === '/clear') {
      await clearAdminRemarkInput(kv, user.id, user.id, 0);
      const outcome = await applyUserRemark({
        tg, db, kv, groupId, uid: pendingRemark.uid, rawRemark: '', t, cardRef: pendingRemark.cardRef,
      });
      await tg.sendMsg({ chatId: user.id, text: outcome.text });
      return;
    }
    if (!msg.text) {
      await tg.sendMsg({ chatId: user.id, text: t('remark.promptTextOnly') });
      return;
    }
    if (!trimmed.startsWith('/')) {
      await clearAdminRemarkInput(kv, user.id, user.id, 0);
      const outcome = await applyUserRemark({
        tg, db, kv, groupId, uid: pendingRemark.uid, rawRemark: msg.text, t, cardRef: pendingRemark.cardRef,
      });
      await tg.sendMsg({ chatId: user.id, text: outcome.text });
      return;
    }
    await clearAdminRemarkInput(kv, user.id, user.id, 0);
  }

  const pendingNumeric = await getAdminNumericInput(kv, user.id);
  if (pendingNumeric) {
    const cfg = getAdminNumericFieldConfig(pendingNumeric.field);
    if (!cfg) {
      await clearAdminNumericInput(kv, user.id);
    } else if (msg.text?.trim() === '/cancel') {
      await clearAdminNumericInput(kv, user.id);
      await tg.sendMsg({ chatId: user.id, text: t('admin.numericCanceled') });
      return;
    } else if (!msg.text) {
      await tg.sendMsg({ chatId: user.id, text: buildAdminNumericPromptText(t, cfg) });
      return;
    } else if (!msg.text.startsWith('/')) {
      const value = parseStrictInt(msg.text);
      if (value === null || value < cfg.min || value > cfg.max) {
        await tg.sendMsg({
          chatId: user.id,
          text: t('admin.numericInvalid', { label: t(cfg.labelKey), min: cfg.min, max: cfg.max, unit: cfg.unit || '' }),
        });
        return;
      }

      await db.setSetting(pendingNumeric.field, String(value));
      await clearAdminNumericInput(kv, user.id);

      const withUnit = cfg.unit ? `${value}${cfg.unit}` : String(value);
      await tg.sendMsg({
        chatId: user.id,
        text: t('admin.numericSaved', { label: t(cfg.labelKey), value: withUnit }),
      });
      await sendPanel();
      return;
    } else {
      await clearAdminNumericInput(kv, user.id);
    }
  }

  const pendingFilter = await getAdminFilterInput(kv, user.id);
  if (pendingFilter) {
    if (msg.text?.trim() === '/cancel') {
      await clearAdminFilterInput(kv, user.id);
      const latest = await db.getAllSettings();
      await tg.sendMsg({ chatId: user.id, text: buildMessageFilterManageText(latest, t), kb: buildMessageFilterManageKb(t) });
      return;
    }

    if (!msg.text || msg.text.startsWith('/')) {
      await tg.sendMsg({ chatId: user.id, text: buildMessageFilterInputPrompt(pendingFilter.action, pendingFilter.type, t) });
      return;
    }

    if (pendingFilter.action === 'remove') {
      const latest = await db.getAllSettings();
      const { removed } = await removeMessageFilterRule(db, latest, msg.text.trim());
      await clearAdminFilterInput(kv, user.id);

      if (!removed) {
        await tg.sendMsg({ chatId: user.id, text: t('filter.notFound') });
      } else {
        await tg.sendMsg({
          chatId: user.id,
          text: t('filter.removed', { rule: getLocalizedMessageFilterRuleLabel(removed, t) }),
        });
      }

      const refreshed = await db.getAllSettings();
      await tg.sendMsg({ chatId: user.id, text: buildMessageFilterManageText(refreshed, t), kb: buildMessageFilterManageKb(t) });
      return;
    }

    try {
      const latest = await db.getAllSettings();
      const nextRules = await addMessageFilterRule(db, latest, {
        type: pendingFilter.type || 'text',
        value: msg.text.trim(),
      });
      await clearAdminFilterInput(kv, user.id);
      const addedRule = nextRules[nextRules.length - 1];
      await tg.sendMsg({
        chatId: user.id,
        text: t('filter.added', { rule: getLocalizedMessageFilterRuleLabel(addedRule, t) }),
      });
      const refreshed = await db.getAllSettings();
      await tg.sendMsg({ chatId: user.id, text: buildMessageFilterManageText(refreshed, t), kb: buildMessageFilterManageKb(t) });
    } catch (e) {
      logError('BOT', 'adminFilterAdd', e, { adminId: user.id });
      await tg.sendMsg({ chatId: user.id, text: t('filter.invalid', { error: e?.message || '' }) });
      await tg.sendMsg({ chatId: user.id, text: buildMessageFilterInputPrompt(pendingFilter.action, pendingFilter.type, t) });
    }
    return;
  }

  if (msg.text?.startsWith('/')) {
    const parts = msg.text.trim().split(/\s+/);
    const cmd = parts[0].split('@')[0].slice(1).toLowerCase();
    const arg = parts[1];

    if (cmd === 'admin') { await sendPanel(); return; }
    if (cmd === 'start') { await sendPanel(); return; }
    if (cmd === 'help') {
      await tg.sendMsg({ chatId: user.id, text: t('admin.helpText') });
      return;
    }
    if (cmd === 'stats') {
      const s = await db.getStats();
      await tg.sendMsg({
        chatId: user.id,
        text: t('admin.stats', s),
        kb: [[
          { text: t('cb.back'), callback_data: 'adm:list' },
          { text: t('admin.close'), callback_data: 'adm:close' },
        ]],
      });
      return;
    }
    if (cmd === 'ban' && arg) {
      const uid = parseInt(arg, 10);
      if (protectedAdminIds.has(uid)) {
        await tg.sendMsg({ chatId: user.id, text: t('admin.cannotBanAdmin') });
        return;
      }
      await db.blockUser(uid, t('admin.reason.commandBan'), user.id, true);
      await tg.sendMsg({ chatId: user.id, text: t('admin.banned', { uid: arg }) });
      return;
    }
    if (cmd === 'unban' && arg) {
      await db.unblockUser(parseInt(arg, 10));
      await tg.sendMsg({ chatId: user.id, text: t('admin.unbanned', { uid: arg }) });
      return;
    }
    if (cmd === 'wl' && arg) {
      await db.addToWhitelist(parseInt(arg, 10), t('admin.reason.commandWhitelist'), String(user.id));
      await tg.sendMsg({ chatId: user.id, text: t('admin.wlAdded', { uid: arg }) });
      return;
    }
    if (cmd === 'unwl' && arg) {
      await db.removeFromWhitelist(parseInt(arg, 10));
      await tg.sendMsg({ chatId: user.id, text: t('admin.wlRemoved', { uid: arg }) });
      return;
    }
    if (cmd === 'info' && arg) {
      const u = await db.getUser(parseInt(arg, 10));
      if (!u) { await tg.sendMsg({ chatId: user.id, text: t('admin.userNotFound') }); return; }
      await sendUserMsg({
        tg, settings, waitUntil, chatId: user.id,
        text: buildDetailText(u, await db.isWhitelisted(u.user_id), t), kb: fullUserKb(u.user_id, u, t),
      });
      return;
    }
    if (cmd === 'remark' || cmd === 'note' || cmd === 'delremark' || cmd === 'unremark' || cmd === 'clearremark') {
      const targetUid = parseStrictInt(arg);
      if (!targetUid || targetUid < 1) {
        await tg.sendMsg({ chatId: user.id, text: t('remark.usagePrivate') });
        return;
      }
      const targetUser = await db.getUser(targetUid, { fresh: true });
      if (!targetUser) {
        await tg.sendMsg({ chatId: user.id, text: t('admin.userNotFound') });
        return;
      }
      const trimmed = msg.text.trim();
      const afterCmd = trimmed.slice(parts[0].length).trim();
      const remarkText = afterCmd.slice(String(arg).length).trim();

      if (cmd === 'delremark' || cmd === 'unremark' || cmd === 'clearremark' || remarkText.toLowerCase() === 'clear' || remarkText === '-') {
        const outcome = await applyUserRemark({ tg, db, kv, groupId, uid: targetUid, rawRemark: '', t });
        await tg.sendMsg({ chatId: user.id, text: outcome.text });
        return;
      }
      if (!remarkText) {
        await tg.sendMsg({
          chatId: user.id,
          text: t('remark.current', {
            uid: targetUid,
            remark: targetUser.remark ? esc(targetUser.remark) : t('list.none'),
          }) + `\n\n${t('remark.usagePrivate')}`,
        });
        return;
      }
      const outcome = await applyUserRemark({ tg, db, kv, groupId, uid: targetUid, rawRemark: remarkText, t });
      await tg.sendMsg({ chatId: user.id, text: outcome.text });
      return;
    }
    if (cmd === 'filters') {
      const latest = await db.getAllSettings();
      await tg.sendMsg({ chatId: user.id, text: buildMessageFilterManageText(latest, t), kb: buildMessageFilterManageKb(t) });
      return;
    }
    if (cmd === 'addfilter') {
      const rawInput = msg.text.trim().slice(parts[0].length).trim();
      const parsed = parseMessageFilterInput(rawInput);
      if (!parsed) {
        await tg.sendMsg({ chatId: user.id, text: t('filter.addHelp') });
        return;
      }

      try {
        const latest = await db.getAllSettings();
        const nextRules = await addMessageFilterRule(db, latest, parsed);
        const addedRule = nextRules[nextRules.length - 1];
        await tg.sendMsg({
          chatId: user.id,
          text: t('filter.added', { rule: getLocalizedMessageFilterRuleLabel(addedRule, t) }),
        });
        const refreshed = await db.getAllSettings();
        await tg.sendMsg({ chatId: user.id, text: buildMessageFilterManageText(refreshed, t), kb: buildMessageFilterManageKb(t) });
      } catch (e) {
        await tg.sendMsg({ chatId: user.id, text: t('filter.invalid', { error: e?.message || '' }) });
      }
      return;
    }
    if (cmd === 'delfilter') {
      if (!arg) {
        await tg.sendMsg({ chatId: user.id, text: t('filter.delHelp') });
        return;
      }

      const latest = await db.getAllSettings();
      const { removed } = await removeMessageFilterRule(db, latest, arg);
      if (!removed) {
        await tg.sendMsg({ chatId: user.id, text: t('filter.notFound') });
        return;
      }

      await tg.sendMsg({
        chatId: user.id,
        text: t('filter.removed', { rule: getLocalizedMessageFilterRuleLabel(removed, t) }),
      });
      const refreshed = await db.getAllSettings();
      await tg.sendMsg({ chatId: user.id, text: buildMessageFilterManageText(refreshed, t), kb: buildMessageFilterManageKb(t) });
      return;
    }

    await tg.sendMsg({ chatId: user.id, text: t('admin.unknownCmd') });
    return;
  }

  await runAfterVerification(ctx, msg, describeMessage(msg, t), async () => {
    const shouldForward = await shouldProcessMessageOnce(kv, 'admin-private-notify', msg.chat.id, msg.message_id);
    if (!shouldForward) return;

    const adminThreadId = await getOrCreateThread(tg, db, user, groupId, kv, t);
    if (!adminThreadId) {
      await notifySendFailure({
        tg,
        chatId: user.id,
        msgId: msg.message_id,
        text: t('admin.sendFail', { reason: t('sendFailReason.topicNotFound') }),
      });
      if (settings.ADMIN_NOTIFY_ENABLED === 'true') await sendPanel();
      return;
    }

    const fwdRes = await tg.copyMsg({
      chatId: groupId,
      fromChatId: msg.chat.id,
      msgId: msg.message_id,
      threadId: adminThreadId,
    });
    if (fwdRes.ok) {
      await tg.sendMsg({ chatId: user.id, text: t('admin.forwarded') });
    } else {
      await notifySendFailure({
        tg,
        chatId: user.id,
        msgId: msg.message_id,
        text: t('admin.sendFail', { reason: formatSendFailReason(fwdRes, t) }),
      });
      if (settings.ADMIN_NOTIFY_ENABLED === 'true') await sendPanel();
    }
  });
}

export { handleAdminPrivateMsg };
