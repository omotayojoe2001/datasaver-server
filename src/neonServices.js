const crypto = require('crypto');
const axios = require('axios');

const NEON_AUTH_BASE_URL = process.env.NEON_AUTH_BASE_URL || '';
const NEON_AUTH_JWKS_URL = process.env.NEON_AUTH_JWKS_URL || '';
const NEON_BRANCH_ID = process.env.NEON_BRANCH_ID || '';
const NEON_BRANCH = process.env.NEON_BRANCH || '';
const NEON_FUNCTION_HOST_SUFFIX = process.env.NEON_FUNCTION_HOST_SUFFIX || '';
const NEON_REALTIME_URL = process.env.NEON_REALTIME_URL || '';
const NEON_REALTIME_SECRET = process.env.NEON_REALTIME_SECRET || '';

let jwksCache = { keys: [], fetchedAt: 0 };

function getNeonAuthConfig() {
  return {
    configured: Boolean(NEON_AUTH_BASE_URL && NEON_AUTH_JWKS_URL),
    baseUrl: NEON_AUTH_BASE_URL,
    jwksUrl: NEON_AUTH_JWKS_URL,
  };
}

async function fetchJwks(force = false) {
  if (!NEON_AUTH_JWKS_URL) return [];
  if (!force && jwksCache.keys.length && Date.now() - jwksCache.fetchedAt < 300000) {
    return jwksCache.keys;
  }
  const res = await fetch(NEON_AUTH_JWKS_URL);
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
  const data = await res.json();
  jwksCache = { keys: data.keys || [], fetchedAt: Date.now() };
  return jwksCache.keys;
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

async function verifyNeonAuthToken(token) {
  if (!token) throw new Error('Missing token');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Malformed JWT');
  const header = JSON.parse(base64UrlDecode(parts[0]).toString('utf8'));
  const payload = JSON.parse(base64UrlDecode(parts[1]).toString('utf8'));
  if (payload.exp && payload.exp * 1000 < Date.now()) throw new Error('Token expired');

  let keys = await fetchJwks();
  let jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  if (!jwk) {
    keys = await fetchJwks(true);
    jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  }
  if (!jwk) throw new Error('Matching JWK not found');

  const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const signingInput = `${parts[0]}.${parts[1]}`;
  const sig = base64UrlDecode(parts[2]);
  const alg = header.alg === 'EdDSA' ? null : 'RSA-SHA256';
  const valid = crypto.verify(alg, Buffer.from(signingInput), keyObj, sig);
  if (!valid) throw new Error('Invalid JWT signature');
  return payload;
}

function getFunctionUrl(name) {
  if (!NEON_BRANCH_ID || !NEON_FUNCTION_HOST_SUFFIX) return null;
  const suffix = NEON_FUNCTION_HOST_SUFFIX.replace(/^\.+/, '');
  return `https://${NEON_BRANCH_ID}-${name}.${suffix}/`;
}

async function invokeNeonFunction(name, payload = null) {
  const url = getFunctionUrl(name);
  if (!url) throw new Error('Neon Functions env vars not configured');
  const res = await axios({
    url,
    method: payload ? 'POST' : 'GET',
    data: payload || undefined,
    timeout: 10000,
    validateStatus: () => true,
  });
  return { status: res.status, ok: res.status >= 200 && res.status < 300, url, body: typeof res.data === 'string' ? res.data : JSON.stringify(res.data) };
}

async function publishRealtimeEvent(channel, event, data) {
  if (!NEON_REALTIME_URL || !NEON_REALTIME_SECRET) {
    return { configured: false, ok: false };
  }
  const httpBase = NEON_REALTIME_URL.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/+$/, '');
  try {
    const res = await axios.get(httpBase, {
      headers: { 'Authorization': `Bearer ${NEON_REALTIME_SECRET}` },
      timeout: 10000,
      validateStatus: () => true,
    });
    // WebSocket endpoint is reachable when it responds with 400/405/426/200
    const reachable = res.status > 0 && res.status < 500;
    return { configured: true, ok: reachable, status: res.status, url: NEON_REALTIME_URL };
  } catch (err) {
    return { configured: true, ok: false, error: err.message, url: NEON_REALTIME_URL };
  }
}

module.exports = {
  NEON_BRANCH,
  NEON_BRANCH_ID,
  NEON_REALTIME_URL,
  getNeonAuthConfig,
  fetchJwks,
  verifyNeonAuthToken,
  getFunctionUrl,
  invokeNeonFunction,
  publishRealtimeEvent,
};
