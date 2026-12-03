import express from 'express';
import { LocalKV } from './bindings/kv.js';
import { LocalD1 } from './bindings/d1.js';
import { DB } from '../functions/_shared/db.js';
import { setupCommands } from '../functions/_shared/bot.js';
import { TG } from '../functions/_shared/tg.js';
import { onRequestPost as webhook } from '../functions/webhook.js';
import { onRequest as verify } from '../functions/verify/[id].js';

const kv = new LocalKV();
await kv._ensureReady();
if (process.env.NODE_ENV === 'production' && process.env.KV_PERSIST !== 'false' && !kv._persist) {
  throw new Error('Persistent KV storage could not be opened');
}
const d1 = process.env.D1_FILE ? new LocalD1() : null;
const hyperdrive = process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : null;
const env = { ...process.env, KV: kv, D1: d1, HYPERDRIVE: hyperdrive };
const fallbackConfigured = await new DB(kv, d1, hyperdrive).getSetting('TURNSTILE_FALLBACK_ENABLED');
const db = new DB(kv, d1, hyperdrive);
await db.autoRepair(false, env.ACTIVE_DB);
for (const key of ['BOT_TOKEN', 'FORUM_GROUP_ID', 'ADMIN_IDS', 'WEBHOOK_URL', 'WEBHOOK_SECRET']) {
  if (env[key]) await db.setSetting(key, env[key]);
}
if (['true', 'false'].includes(env.TURNSTILE_FALLBACK_ENABLED) && fallbackConfigured === null) {
  await db.setSetting('TURNSTILE_FALLBACK_ENABLED', env.TURNSTILE_FALLBACK_ENABLED);
}
const settings = await db.getAllSettings();

const app = express();
app.disable('x-powered-by');
const tasks = new Set();
const waitUntil = promise => {
  const task = Promise.resolve(promise).catch(error => console.error('[bot]', error));
  tasks.add(task);
  task.then(() => tasks.delete(task));
};

const adapt = handler => async (req, res) => {
  const method = req.method;
  const request = new Request(new URL(req.originalUrl, 'http://localhost'), {
    method,
    headers: req.headers,
    body: method === 'POST' ? req.body : undefined,
  });
  const response = await handler({ request, env, params: req.params, waitUntil });
  response.headers.forEach((value, name) => res.set(name, value));
  res.status(response.status).send(Buffer.from(await response.arrayBuffer()));
};

app.get('/healthz', (_req, res) => res.type('text').send('ok'));
app.post('/webhook', express.raw({ type: '*/*', limit: '256kb' }), adapt(webhook));
app.get('/verify/:id', adapt(verify));
app.post('/verify/:id', express.raw({ type: '*/*', limit: '8kb' }), adapt(verify));
app.use((_req, res) => res.sendStatus(404));

const port = Number(env.PORT || 3000);
const server = app.listen(port, env.HOST || '0.0.0.0', () => console.log(`[bot] listening on ${port}`));
if (settings.BOT_TOKEN) {
  waitUntil((async () => {
    const tg = new TG(settings.BOT_TOKEN);
    const menu = await tg.setChatMenuButton();
    if (!menu.ok) console.error('[bot] unable to switch to the Telegram commands menu:', menu.error_code);
    await setupCommands(tg, settings);
    if (env.WEBHOOK_URL && settings.WEBHOOK_SECRET) {
      const result = await tg.setWebhook({ url: settings.WEBHOOK_URL, secret: settings.WEBHOOK_SECRET });
      if (!result.ok) console.error('[bot] unable to register Telegram webhook:', result.error_code);
    }
  })());
}

function shutdown() {
  server.close(async () => {
    await Promise.allSettled([...tasks]);
    process.exit(0);
  });
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
