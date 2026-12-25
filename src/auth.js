import crypto from 'node:crypto';
import { config } from './config.js';

// Timing-safe string comparison that tolerates length differences.
export function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) {
    // Still run a comparison to keep timing roughly constant.
    crypto.timingSafeEqual(ab, ab);
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

export function checkPassword(input) {
  if (!config.password) return false;
  return safeEqual(input, config.password);
}

function sign(payloadB64) {
  return crypto.createHmac('sha256', config.secret).update(payloadB64).digest('base64url');
}

// Token format: <base64url(json)>.<base64url(hmac)>
export function issueToken() {
  const payload = { iat: Date.now() };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${payloadB64}.${sign(payloadB64)}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string') return false;
  const [payloadB64, mac] = token.split('.');
  if (!payloadB64 || !mac) return false;
  const expected = sign(payloadB64);
  if (!safeEqual(mac, expected)) return false;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString());
    const ageMs = Date.now() - (payload.iat || 0);
    if (ageMs < 0 || ageMs > config.cookieMaxAge * 1000) return false;
    return true;
  } catch {
    return false;
  }
}

// Redeem a unified-hub SSO token. Polymux holds NO signing secret by design: the
// token is opaque and gets validated server-to-server by POSTing it to systems'
// verify endpoint. Returns true iff systems says ok AND it's for THIS app + tenant.
// Never throws (any failure → false → caller falls through to normal login).
export async function redeemSsoToken(token) {
  if (!config.ssoVerifyUrl) return false;
  if (!token || typeof token !== 'string' || token.length > 512) return false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5000);
  try {
    const res = await fetch(config.ssoVerifyUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: ac.signal,
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    if (!data || data.ok !== true || data.app !== 'ccdeck') return false;
    if (!config.tenantId || data.tenant !== config.tenantId) return false; // untenanted = refuse
    return true;
  } catch {
    return false; // network error / timeout / bad JSON → not authenticated
  } finally {
    clearTimeout(timer);
  }
}

// Did a sandboxed page (a card Friday designed) send this? Cards may use the internet, and Firefox sends our cookie
// along with what they ask for, so a cookie on such a request signs nobody in. Our own pages are same-origin, the
// hub's frames are navigations. Chromium's sockets carry no Sec-Fetch headers, hence the origin.
export function fromCard(h) {
  return (h['sec-fetch-site'] === 'cross-site' && ['cors', 'no-cors', 'websocket'].includes(h['sec-fetch-mode']))
    || (h.origin === 'null' && h['sec-fetch-site'] !== 'same-origin');
}

// Extract and verify the auth cookie from a request's headers (used at ws upgrade).
export function isRequestAuthed(headers) {
  const rawCookieHeader = headers.cookie;
  if (!rawCookieHeader || fromCard(headers)) return false;
  const pairs = rawCookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const name = pair.slice(0, idx).trim();
    if (name === config.cookieName) {
      const value = decodeURIComponent(pair.slice(idx + 1).trim());
      return verifyToken(value);
    }
  }
  return false;
}
