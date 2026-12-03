import { DB } from './_shared/db.js';
import { processUpdate } from './_shared/bot.js';
import { createT, normalizeLocale } from '../shared/i18n.js';
import { logError } from './_shared/error-handler.js';

function timingSafeEqualStr(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  const len = Math.max(sa.length, sb.length);
  let diff = sa.length ^ sb.length;
  for (let i = 0; i < len; i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export async function onRequestPost({ request, env, waitUntil }) {
  try {
    if (!env.KV) return new Response('KV unavailable', { status: 500 });
    const db = new DB(env.KV, env.D1 || null, env.HYPERDRIVE || null);
    const t = createT(normalizeLocale(await db.getSetting('BOT_LOCALE')));
    const secret = String(await db.getSetting('WEBHOOK_SECRET') || '').trim();
    const received = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (!secret) return new Response(t('webhook.unauthorized'), { status: 503 });
    if (!received || !timingSafeEqualStr(received, secret)) return new Response(t('webhook.unauthorized'), { status: 401 });

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response(t('webhook.badJson'), { status: 400 });
    }
    if (!update || typeof update !== 'object') return new Response(t('webhook.badJson'), { status: 400 });

    await db.autoRepair();
    const task = processUpdate(update, { _db: db, KV: env.KV, env, waitUntil });
    if (waitUntil) waitUntil(task);
    else await task;
    return new Response(t('webhook.ok'));
  } catch (e) {
    logError('WEBHOOK', 'handler', e);
    return new Response(createT('zh-hans')('webhook.internalServerError'), { status: 500 });
  }
}
