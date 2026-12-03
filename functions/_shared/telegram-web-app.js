const hmac = { name: 'HMAC', hash: 'SHA-256' };
const encode = value => new TextEncoder().encode(value);

// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export async function getMiniAppUserId(initData, botToken) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash') || '';
  const time = Number(params.get('auth_date'));
  const now = Math.floor(Date.now() / 1000);
  if (!/^[0-9a-f]{64}$/.test(hash) || !Number.isInteger(time) || time < now - 900 || time > now + 30) {
    return null;
  }
  params.delete('hash');
  params.sort();
  const data = [...params].map(([key, value]) => `${key}=${value}`).join('\n');
  const signature = Uint8Array.from(hash.match(/../g), byte => parseInt(byte, 16));

  const constant = await crypto.subtle.importKey('raw', encode('WebAppData'), hmac, false, ['sign']);
  const secret = await crypto.subtle.sign('HMAC', constant, encode(botToken));
  const key = await crypto.subtle.importKey('raw', secret, hmac, false, ['verify']);
  if (!await crypto.subtle.verify('HMAC', key, signature, encode(data))) return null;

  try {
    const user = JSON.parse(params.get('user'));
    return Number.isSafeInteger(user?.id) && user.id > 0 ? user.id : null;
  } catch {
    return null;
  }
}
