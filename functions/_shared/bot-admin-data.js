import { logAuditAction } from './audit-log.js';
import { DEFAULT_SETTINGS } from './db-settings.js';
import { exportBusinessDataSql, importBusinessDataSql, parseBusinessSql } from './db-sql.js';
import { withOperationLock } from './op-lock.js';
import { isProtectedAdminUid, randId } from './bot-utils.js';
import { clearVerification, withVerificationLock } from './bot-verify.js';
import { esc } from './tg.js';

const maintenanceCommands = new Set(['backup', 'restore', 'clear_data', 'database', 'deletechat', 'deleteuser']);
const maxDocumentSize = 20 * 1024 * 1024;
const secretSettings = new Set(['BOT_TOKEN', 'WEBHOOK_SECRET', 'ADMIN_IDS', 'FORUM_GROUP_ID', 'WEBHOOK_URL', 'ACTIVE_DB']);
const confirmKey = id => `admin-confirm:${id}`;

async function confirm(ctx, adminId, operation, value) {
  const { tg, kv, t } = ctx;
  const id = randId();
  await kv.put(confirmKey(id), JSON.stringify({ adminId, operation, value }), { expirationTtl: 180 });
  await tg.sendMsg({
    chatId: adminId, text: t(`ops.confirm.${operation}`, { value: esc(value) }),
    kb: [[
      { text: t('ops.confirmButton'), callback_data: `op:yes:${id}` },
      { text: t('ops.cancelButton'), callback_data: `op:no:${id}` },
    ]],
  });
}

export async function handleDataCommand(command, args, msg, ctx) {
  if (!maintenanceCommands.has(command)) return false;
  const { db, tg, settings, t, env } = ctx;
  const adminId = msg.from.id;
  const reply = text => tg.sendMsg({ chatId: adminId, text });

  if (command === 'database') {
    const [target] = args;
    const active = await db.getActiveDb();
    if (!target || target === active) {
      await reply(t('ops.database', { active }));
    } else if (target === 'kv' || (target === 'd1' && env?.D1) || (target === 'hyperdrive' && env?.HYPERDRIVE)) {
      await confirm(ctx, adminId, command, target);
    } else {
      await reply(t('ops.invalidDatabase'));
    }
    return true;
  }

  if (command === 'deletechat' || command === 'deleteuser') {
    const uid = Number(args[0]);
    if (!Number.isSafeInteger(uid) || uid < 1 || isProtectedAdminUid(uid, settings) || !await db.getUser(uid)) {
      await reply(t('ops.deleteUsage'));
    } else {
      await confirm(ctx, adminId, command, uid);
    }
    return true;
  }

  const password = env?.BACKUP_PASSWORD;
  if (!password) { await reply(t('ops.backupPassword')); return true; }

  if (command === 'backup') {
    const data = await exportBusinessDataSql(db, await db.getActiveDb(), {
      password, includeWebUsers: false, includeSecrets: false, secretKeys: [...secretSettings],
    });
    if (data.byteLength > maxDocumentSize) { await reply(t('ops.fileTooLarge')); return true; }
    const result = await tg.sendMediaUpload({
      chatId: adminId, kind: 'document', blob: new Blob([data]), filename: 'telegram-chatbot.tgcb',
    });
    if (!result.ok) await reply(t('ops.failed'));
    else await logAuditAction(db, ctx.kv, 'data.export', adminId);
  } else if (command === 'restore') {
    const file = msg.reply_to_message?.document;
    if (!file?.file_id || !file.file_size || file.file_size > maxDocumentSize) {
      await reply(t('ops.restoreUsage'));
    } else {
      await confirm(ctx, adminId, command, file.file_id);
    }
  } else {
    await confirm(ctx, adminId, command, '');
  }
  return true;
}

async function deleteUserData(ctx, operation, uid) {
  const { db, kv, tg, settings } = ctx;
  const locked = await withVerificationLock(kv, uid, async () => {
    const user = await db.getUser(uid, { fresh: true });
    if (!user || isProtectedAdminUid(uid, settings)) throw new Error('User is unavailable');
    if (user.thread_id && operation === 'deletechat') {
      const params = { chatId: Number(settings.FORUM_GROUP_ID), threadId: user.thread_id };
      const deleted = await tg.deleteForumTopic(params);
      if (!deleted.ok && !/thread not found|topic_deleted|topic not found/i.test(deleted.description || '')) {
        throw new Error('Telegram could not delete the topic');
      }
    }
    await clearVerification(ctx, uid, await db.getVerify(uid));
    if (operation === 'deleteuser') {
      await kv.delete(`verify-reset:${uid}`);
      await db.deleteUser(uid);
    } else {
      await db.deleteUserMsgs(uid);
      await db.clearUserThread(uid);
      if (!await db.isWhitelisted(uid)) await db.setUserVerified(uid, false);
    }
  });
  if (!locked.acquired) throw new Error('User operation is already in progress');
}

async function restoreData(ctx, operation, fileId) {
  const { db, env, tg } = ctx;
  const password = env?.BACKUP_PASSWORD;
  if (!password) throw new Error('BACKUP_PASSWORD missing');
  const active = await db.getActiveDb();
  const settings = await db.getAllSettings();

  let records;
  if (operation === 'restore') {
    const file = await tg.getFile({ fileId });
    if (!file.ok || !file.result?.file_path || file.result.file_size > maxDocumentSize) throw new Error('Backup file unavailable');
    const response = await tg.fetchFile(file.result.file_path);
    if (!response.ok) throw new Error('Backup download failed');
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > maxDocumentSize) throw new Error('Backup exceeds file size limit');
    records = await parseBusinessSql(new Uint8Array(bytes), { password });
    const imported = Object.fromEntries(records.settings
      .filter(({ key }) => Object.hasOwn(DEFAULT_SETTINGS, key) && !secretSettings.has(key))
      .map(({ key, value }) => [key, value]));
    records.settings = Object.entries({ ...settings, ...imported }).map(([key, value]) => ({ key, value }));
    records.web_users = [];
  }

  const snapshot = await exportBusinessDataSql(db, active, { password, includeSecrets: true, includeWebUsers: false });
  const apply = async data => {
    await importBusinessDataSql({
      records: data, target: active, kvStore: db._kv, d1Store: db._d1, hyperdriveStore: db._hyperdrive,
      clearFn: () => db.clearAppDataPreserveWebUsers(),
    });
  };
  try {
    if (records) {
      await apply(records);
    } else {
      await db.clearAppDataPreserveWebUsers();
      for (const [key, value] of Object.entries(settings)) await db.setSetting(key, value);
    }
  } catch (error) {
    await apply(await parseBusinessSql(snapshot, { password }));
    throw error;
  }
}

export async function handleAdminConfirmation(q, ctx) {
  const { kv, db, tg, t } = ctx;
  const [, response, id] = q.data.split(':');
  if (!/^[a-f0-9]{24}$/.test(id)) return;
  const adminId = q.from.id;
  const key = confirmKey(id);

  await withOperationLock({ kv, name: 'bot-maintenance', owner: adminId, ttlSec: 900 }, async () => {
    const raw = await kv.get(key);
    const request = raw && JSON.parse(raw);
    if (request?.adminId !== adminId) {
      await tg.answerCb({ id: q.id, text: t('ops.confirmExpired') });
      return;
    }
    await kv.delete(key);
    await tg.answerCb({ id: q.id });
    const notify = text => tg.editText({ chatId: adminId, msgId: q.message.message_id, text, kb: [] });
    if (response !== 'yes') { await notify(t('ops.cancelButton')); return; }
    const { operation, value } = request;

    try {
      await notify(t('ops.working'));
      if (operation === 'database') {
        const active = await db.getActiveDb();
        if (active !== value) {
          await db.syncData(active, value);
          try {
            await db.switchDb(value);
          } catch (error) {
            await db.switchDb(active);
            throw error;
          }
        }
      } else if (operation === 'restore' || operation === 'clear_data') {
        await restoreData(ctx, operation, value);
      } else if (operation === 'deletechat' || operation === 'deleteuser') {
        await deleteUserData(ctx, operation, value);
      } else {
        throw new Error('Unknown administrative operation');
      }
      await logAuditAction(db, kv, operation, adminId, operation === 'restore' ? {} : { value });
      await notify(t('ops.done'));
    } catch (error) {
      console.error('[bot admin]', operation, error);
      await notify(t('ops.failed'));
    }
  });
}
