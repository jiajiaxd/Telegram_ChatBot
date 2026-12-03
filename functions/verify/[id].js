import { DB } from '../_shared/db.js';
import { TG, esc } from '../_shared/tg.js';
import { createBotT } from '../_shared/bot-i18n.js';
import {
  finishVerification, isActiveChallenge, turnstileKey, withVerificationLock,
} from '../_shared/bot-verify.js';
import { getTurnstileOrigin } from '../_shared/turnstile-config.js';

const action = 'telegram_verify';
const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
};

function page({ message, status = 200, form = '', lang = 'zh-Hans' }) {
  return new Response(`<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Turnstile</title>${form ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>' : ''}
</head><body><main><p>${esc(message)}</p>${form}</main></body></html>`, { status, headers });
}

export async function onRequest({ request, env, params }) {
  const id = params.id;
  if (!env.KV || !/^[a-f0-9]{24}$/.test(id)) return new Response(null, { status: 404 });
  const kv = env.KV;
  const db = new DB(kv, env.D1 || null, env.HYPERDRIVE || null);
  const settings = await db.getAllSettings();
  const origin = getTurnstileOrigin(settings, env);
  if (!origin || !settings.BOT_TOKEN) return new Response(null, { status: 404 });

  const t = createBotT(settings.BOT_LOCALE);
  const lang = { 'zh-hans': 'zh-Hans', 'zh-hant': 'zh-Hant', en: 'en' }[settings.BOT_LOCALE];
  const uid = Number(await kv.get(turnstileKey(id)));
  const record = uid && await db.getVerify(uid);
  const expired = () => page({ message: t('verify.expired'), status: 410, lang });
  if (!isActiveChallenge(record, id) || !record.turnstile) return expired();

  const form = `<form method="post">
<div class="cf-turnstile" data-sitekey="${esc(env.TURNSTILE_SITE_KEY)}" data-action="${action}" data-cdata="${id}"></div>
<button type="submit">${esc(t('verify.turnstileSubmit'))}</button>
</form>`;
  if (request.method === 'GET') return page({ message: t('verify.turnstile'), form, lang });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });

  const retry = () => page({ message: t('verify.turnstileFailed'), status: 400, form, lang });
  if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) return retry();
  const body = await request.text();
  if (body.length > 8192) return retry();
  const token = new URLSearchParams(body).get('cf-turnstile-response');
  if (!token || token.length > 2048) return retry();

  const lock = await withVerificationLock(kv, uid, async () => {
    const current = await db.getVerify(uid);
    if (!isActiveChallenge(current, id) || !current.turnstile) return expired();
    let result;
    try {
      const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return retry();
      result = await response.json();
    } catch {
      return retry();
    }
    if (!result.success || result.hostname !== new URL(origin).hostname || result.action !== action || result.cdata !== id) return retry();
    if (current.expires_at <= Date.now()) return expired();
    const ctx = { db, kv, tg: new TG(settings.BOT_TOKEN), t, settings };
    if (!await finishVerification(ctx, uid, current)) return expired();
    return page({ message: t('verify.turnstileDone'), lang });
  });
  return lock.acquired ? lock.value : page({ message: t('verify.turnstileFailed'), status: 429, form, lang });
}
