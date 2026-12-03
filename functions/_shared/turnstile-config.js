export function getTurnstileOrigin(settings, env = {}) {
  if (settings.TURNSTILE_FALLBACK_ENABLED !== 'true' || !env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET_KEY) return null;
  const hostname = String(env.TURNSTILE_HOSTNAME || '').trim().toLowerCase();
  return /^[a-z0-9]+(?:[.-][a-z0-9]+)*\.[a-z]{2,}$/.test(hostname) ? `https://${hostname}` : null;
}
