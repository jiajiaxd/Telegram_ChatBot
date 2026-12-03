import { DB } from '../_shared/db.js';
import { TG, esc } from '../_shared/tg.js';
import { createBotT } from '../_shared/bot-i18n.js';
import {
  finishVerification, isActiveChallenge, turnstileKey, withVerificationLock,
} from '../_shared/bot-verify.js';
import { getTurnstileOrigin } from '../_shared/turnstile-config.js';
import { getMiniAppUserId } from '../_shared/telegram-web-app.js';

const action = 'telegram_verify';
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

const widgetScript = `
const app = window.Telegram?.WebApp;
const status = document.getElementById('status');
const widget = document.getElementById('widget');
const retry = document.getElementById('retry');
app?.ready();

if (app?.initData) {
  app.expand();
  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  script.onload = () => {
    const instance = window.turnstile.render(widget, {
      sitekey: widget.dataset.sitekey,
      action: widget.dataset.action,
      cData: widget.dataset.challenge,
      size: 'flexible',
      callback: async token => {
        status.textContent = status.dataset.verifying;
        try {
          const result = await fetch(location.pathname, {
            method: 'POST',
            body: new URLSearchParams({ 'cf-turnstile-response': token, initData: app.initData }),
          });
          status.textContent = await result.text();
          if (result.ok) {
            widget.hidden = true;
            app.close();
          } else if (result.status === 403 || result.status === 410) {
            widget.hidden = true;
          } else {
            retry.hidden = false;
          }
        } catch {
          status.textContent = status.dataset.failed;
          retry.hidden = false;
        }
      },
      'error-callback': () => {
        status.textContent = status.dataset.failed;
        retry.hidden = false;
      },
    });
    retry.onclick = () => {
      retry.hidden = true;
      status.textContent = status.dataset.prompt;
      window.turnstile.reset(instance);
    };
  };
  script.onerror = () => { status.textContent = status.dataset.failed; };
  status.textContent = status.dataset.prompt;
  document.head.append(script);
}
`;

function page({ t, lang, widget, status = 200 }) {
  const nonce = crypto.randomUUID();
  const policy = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' https://telegram.org https://challenges.cloudflare.com`,
    "connect-src 'self' https://challenges.cloudflare.com",
    'frame-src https://challenges.cloudflare.com',
    'frame-ancestors https://web.telegram.org',
    "base-uri 'none'",
  ].join('; ');
  const body = widget
    ? `<p id="status" role="status"
        data-prompt="${esc(t('verify.turnstile'))}" data-verifying="${esc(t('verify.turnstileVerifying'))}"
        data-failed="${esc(t('verify.turnstileFailed'))}">${esc(t('verify.openInTelegram'))}</p>
      <div id="widget" data-sitekey="${esc(widget.siteKey)}" data-action="${action}" data-challenge="${widget.id}"></div>
      <button id="retry" hidden>${esc(t('verify.turnstileRetry'))}</button>
      <script nonce="${nonce}">${widgetScript}</script>`
    : `<p>${esc(t('verify.expired'))}</p>`;
  return new Response(`<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Turnstile</title>${widget ? '<script src="https://telegram.org/js/telegram-web-app.js"></script>' : ''}
</head><body><main>${body}</main></body></html>`, {
    status,
    headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy },
  });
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
  const lang = { 'zh-hans': 'zh-Hans', 'zh-hant': 'zh-Hant', en: 'en' }[settings.BOT_LOCALE] || 'zh-Hans';
  const uid = Number(await kv.get(turnstileKey(id)));
  const record = uid && await db.getVerify(uid);
  const text = (key, status) => new Response(t(key), { status, headers });
  const expired = () => text('verify.expired', 410);
  if (!isActiveChallenge(record, id) || !record.turnstile) {
    return request.method === 'GET' ? page({ t, lang, status: 410 }) : expired();
  }

  if (request.method === 'GET') return page({ t, lang, widget: { id, siteKey: env.TURNSTILE_SITE_KEY } });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });

  const retry = () => text('verify.turnstileFailed', 400);
  if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) return retry();
  const body = await request.text();
  if (body.length > 8192) return retry();
  const fields = new URLSearchParams(body);
  if (await getMiniAppUserId(fields.get('initData'), settings.BOT_TOKEN) !== uid) {
    return text('verify.openInTelegram', 403);
  }
  const token = fields.get('cf-turnstile-response');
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
    return text('verify.turnstileDone', 200);
  });
  return lock.acquired ? lock.value : text('verify.turnstileFailed', 429);
}
