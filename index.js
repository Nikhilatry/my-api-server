const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Load .env from container root if present (zero extra npm dependencies)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && !process.env[key]) {
      process.env[key] = val;
    }
  }
}

const app = express();
app.set('trust proxy', 1); // Respect X-Forwarded-For behind Cloudflare / Nginx
app.disable('x-powered-by');
app.use(express.json({ limit: '128kb' }));
app.use(express.urlencoded({ extended: false, limit: '16kb' }));

// --- Configuration ---
const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 25590);
const API_KEYS = [
  ...(process.env.API_KEYS ? process.env.API_KEYS.split(',') : []),
  ...(process.env.API_KEY ? [process.env.API_KEY] : [])
]
  .map((k) => k.trim())
  .filter(Boolean);

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';
const BASE_PUBLIC_URL = (process.env.BASE_PUBLIC_URL || 'https://s.pcmb.qzz.io').replace(/\/+$/, '');
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const CANONICAL_REDIRECT = process.env.CANONICAL_REDIRECT === 'true';
const ERROR_IMAGE_URL = process.env.ERROR_IMAGE_URL || 'https://static.pcmb.qzz.io/404-robot.jpeg';
const VISITOR_HASH_SALT = process.env.VISITOR_HASH_SALT || API_KEYS[0] || 'pcmb-default-salt';

const PUBLIC_HOST = (() => {
  try {
    return new URL(BASE_PUBLIC_URL).hostname.toLowerCase();
  } catch {
    return '';
  }
})();

const RESERVED_SLUGS = new Set([
  'api',
  'health',
  'admin',
  'login',
  'privacy',
  'terms',
  'contact',
  'robots.txt',
  'favicon.ico',
  'sitemap.xml',
  'signin',
  'singin',
  'signup'
]);

const SLUG_REGEX = /^[a-zA-Z0-9_-]{3,32}$/;
const TAG_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;

// --- Bounded LRU-style Cache (max 1000 entries, 60s TTL) ---
const URL_CACHE_TTL_MS = 60 * 1000;
const URL_CACHE_MAX_ITEMS = 1000;
const urlCache = new Map();

function getCachedLink(slug) {
  const entry = urlCache.get(slug);
  if (!entry) return null;
  if (Date.now() > entry.cacheExpiresAt) {
    urlCache.delete(slug);
    return null;
  }
  urlCache.delete(slug);
  urlCache.set(slug, entry);
  return entry.data;
}

function setCachedLink(slug, data) {
  if (urlCache.has(slug)) {
    urlCache.delete(slug);
  } else if (urlCache.size >= URL_CACHE_MAX_ITEMS) {
    const oldestKey = urlCache.keys().next().value;
    if (oldestKey) urlCache.delete(oldestKey);
  }
  urlCache.set(slug, {
    data,
    cacheExpiresAt: Date.now() + URL_CACHE_TTL_MS
  });
}

function deleteCachedLink(slug) {
  urlCache.delete(slug);
}

// --- Lightweight In-Memory Rate Limiter (zero extra deps) ---
function createRateLimiter({ windowMs, max }) {
  const hits = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [ip, record] of hits.entries()) {
      if (now > record.resetAt) hits.delete(ip);
    }
  }, windowMs);
  cleanup.unref();

  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let record = hits.get(ip);
    if (!record || now > record.resetAt) {
      record = { count: 0, resetAt: now + windowMs };
      hits.set(ip, record);
    }
    record.count += 1;
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - record.count)));
    if (record.count > max) {
      return res.status(429).json({ error: 'Too many requests, try again shortly' });
    }
    next();
  };
}

const apiLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 120 });
const redirectLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 300 });
const unlockLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 20 });

// --- HTML Helpers (Error & Password Prompt Pages) ---
function escapeHtmlAttr(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderErrorHtml({
  code = 404,
  title = 'Link Not Found',
  message = 'This short link does not exist or may have been removed.'
}) {
  const safeCode = Number(code) || 404;
  const safeTitle = escapeHtmlAttr(title);
  const safeMessage = escapeHtmlAttr(message);
  const safeImg = escapeHtmlAttr(ERROR_IMAGE_URL);
  const safeHost = escapeHtmlAttr(PUBLIC_HOST || 's.pcmb.qzz.io');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeCode} — ${safeTitle}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      background-color: #fafafa;
      background-image: radial-gradient(#d4d4d8 1px, transparent 1px);
      background-size: 24px 24px;
      color: #09090b;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      -webkit-font-smoothing: antialiased;
    }
    .card {
      width: 100%;
      max-width: 460px;
      background: #ffffff;
      border: 1px solid #e4e4e7;
      border-radius: 16px;
      padding: 32px 26px;
      text-align: center;
      box-shadow: 0 10px 30px rgba(9, 9, 11, 0.06);
    }
    .art {
      display: block;
      margin: 0 auto 20px;
      max-width: 100%;
      max-height: 210px;
      width: auto;
      height: auto;
      border-radius: 10px;
      object-fit: contain;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.76rem;
      font-weight: 600;
      color: #dc2626;
      background: #fef2f2;
      border: 1px solid #fecaca;
      padding: 3px 10px;
      border-radius: 999px;
      margin-bottom: 12px;
    }
    .pill::before {
      content: '';
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #ef4444;
    }
    h1 {
      font-size: 1.35rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      margin-bottom: 8px;
    }
    p {
      font-size: 0.92rem;
      color: #52525b;
      line-height: 1.5;
    }
    .footer {
      margin-top: 22px;
      padding-top: 14px;
      border-top: 1px solid #f4f4f5;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.76rem;
      color: #71717a;
    }
  </style>
</head>
<body>
  <main class="card">
    <img class="art" src="${safeImg}" alt="${safeCode} ${safeTitle}" referrerpolicy="no-referrer-when-downgrade" onerror="this.style.display='none'" />
    <span class="pill">HTTP ${safeCode}</span>
    <h1>${safeTitle}</h1>
    <p>${safeMessage}</p>
    <div class="footer">${safeHost}</div>
  </main>
</body>
</html>`;
}

function renderPasswordHtml({ slug, error = '' }) {
  const safeSlug = escapeHtmlAttr(slug);
  const safeHost = escapeHtmlAttr(PUBLIC_HOST || 's.pcmb.qzz.io');
  const safeErr = error ? `<div class="err">${escapeHtmlAttr(error)}</div>` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Protected Link — /${safeSlug}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      background-color: #fafafa;
      background-image: radial-gradient(#d4d4d8 1px, transparent 1px);
      background-size: 24px 24px;
      color: #09090b;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      -webkit-font-smoothing: antialiased;
    }
    .card {
      width: 100%;
      max-width: 400px;
      background: #ffffff;
      border: 1px solid #e4e4e7;
      border-radius: 16px;
      padding: 30px 26px;
      box-shadow: 0 10px 30px rgba(9, 9, 11, 0.06);
      text-align: center;
    }
    .icon {
      width: 46px;
      height: 46px;
      margin: 0 auto 14px;
      border-radius: 12px;
      background: #eef2ff;
      color: #4f46e5;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    h1 { font-size: 1.25rem; font-weight: 700; margin-bottom: 6px; }
    p { font-size: 0.88rem; color: #52525b; margin-bottom: 18px; }
    .err {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #dc2626;
      font-size: 0.82rem;
      padding: 8px 12px;
      border-radius: 8px;
      margin-bottom: 14px;
    }
    input {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid #e4e4e7;
      border-radius: 8px;
      font-size: 0.92rem;
      margin-bottom: 12px;
      outline: none;
    }
    input:focus { border-color: #4f46e5; box-shadow: 0 0 0 3px #eef2ff; }
    button {
      width: 100%;
      padding: 10px 14px;
      border: none;
      border-radius: 8px;
      background: #18181b;
      color: #fff;
      font-size: 0.9rem;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { background: #27272a; }
    .footer {
      margin-top: 18px;
      padding-top: 12px;
      border-top: 1px solid #f4f4f5;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.74rem;
      color: #71717a;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="icon">
      <svg width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"/>
      </svg>
    </div>
    <h1>Password Required</h1>
    <p>Enter the password to continue to <strong>/${safeSlug}</strong>.</p>
    ${safeErr}
    <form method="POST" action="/${safeSlug}">
      <input type="password" name="password" placeholder="Enter password" required autofocus autocomplete="off" />
      <button type="submit">Continue &rarr;</button>
    </form>
    <div class="footer">${safeHost}</div>
  </main>
</body>
</html>`;
}

function sendErrorPage(res, code, title, message) {
  return res
    .status(code)
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(renderErrorHtml({ code, title, message }));
}

// --- Global Middleware ---
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', CORS_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// Optional: 301-redirect requests hitting an old subdomain to the new BASE_PUBLIC_URL
app.use((req, res, next) => {
  if (!CANONICAL_REDIRECT || !PUBLIC_HOST) return next();
  const reqHost = (req.hostname || '').toLowerCase();
  if (
    reqHost &&
    reqHost !== PUBLIC_HOST &&
    reqHost !== 'localhost' &&
    reqHost !== '127.0.0.1' &&
    !req.path.startsWith('/health') &&
    !req.path.startsWith('/api/health')
  ) {
    return res.redirect(301, `${BASE_PUBLIC_URL}${req.originalUrl}`);
  }
  next();
});

// --- Auth & Password Helpers ---
const AUTH_FAIL_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const AUTH_FAIL_MAX = 5;
const authFailures = new Map();

const authFailCleanup = setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of authFailures.entries()) {
    if (now > record.resetAt) authFailures.delete(ip);
  }
}, AUTH_FAIL_WINDOW_MS);
authFailCleanup.unref();

function isValidApiKey(authHeader) {
  const actual = Buffer.from(authHeader);
  let matched = false;
  for (const key of API_KEYS) {
    const expected = Buffer.from(`Bearer ${key}`);
    if (actual.length === expected.length && crypto.timingSafeEqual(actual, expected)) {
      matched = true;
    }
  }
  return matched;
}

function requireAuth(req, res, next) {
  if (API_KEYS.length === 0) {
    return res.status(503).json({ error: 'Server API_KEY is not configured' });
  }

  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  let record = authFailures.get(ip);

  if (record && now > record.resetAt) {
    authFailures.delete(ip);
    record = null;
  }

  if (record && record.count >= AUTH_FAIL_MAX) {
    const retrySec = Math.ceil((record.resetAt - now) / 1000);
    res.setHeader('Retry-After', String(retrySec));
    return res.status(429).json({
      error: `Too many failed login attempts. Try again in ${Math.ceil(retrySec / 60)} min.`
    });
  }

  const authHeader = req.headers.authorization || '';
  if (!isValidApiKey(authHeader)) {
    const updated = record
      ? { count: record.count + 1, resetAt: record.resetAt }
      : { count: 1, resetAt: now + AUTH_FAIL_WINDOW_MS };
    authFailures.set(ip, updated);
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (record) authFailures.delete(ip);
  next();
}

function hashLinkPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plain), salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyLinkPassword(plain, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derived = crypto.scryptSync(String(plain), salt, 32);
  const expected = Buffer.from(keyHex, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

// --- Validation Helpers ---
function isPrivateOrBlockedHost(host) {
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return true;
  }
  const match172 = host.match(/^172\.(\d+)\./);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (PUBLIC_HOST && host === PUBLIC_HOST) return true;
  return false;
}

function isValidHttpUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    const host = parsed.hostname.toLowerCase();
    if (isPrivateOrBlockedHost(host)) return false;
    return true;
  } catch {
    return false;
  }
}

function isValidSlug(slug) {
  return typeof slug === 'string' && SLUG_REGEX.test(slug) && !RESERVED_SLUGS.has(slug.toLowerCase());
}

function parseTag(raw) {
  if (raw === undefined) return { valid: true, value: undefined };
  if (raw === null || raw === '') return { valid: true, value: null };
  const cleaned = String(raw).trim().toLowerCase();
  if (!TAG_REGEX.test(cleaned)) {
    return { valid: false, error: 'Tag must be 1-32 letters, numbers, -, or _' };
  }
  return { valid: true, value: cleaned };
}

function parseMaxClicks(raw) {
  if (raw === undefined) return { valid: true, value: undefined };
  if (raw === null || raw === '') return { valid: true, value: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 1000000000) {
    return { valid: false, error: 'maxClicks must be a positive integer' };
  }
  return { valid: true, value: n };
}

function generateSlug(len = 6) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const maxValid = 256 - (256 % chars.length);
  let out = '';
  while (out.length < len) {
    const bytes = crypto.randomBytes(len * 2);
    for (const byte of bytes) {
      if (byte < maxValid) {
        out += chars[byte % chars.length];
        if (out.length === len) break;
      }
    }
  }
  return out;
}

function parseExpiration({ expiresAt, ttlSeconds }) {
  if (expiresAt === null) return { valid: true, value: null };
  if (typeof ttlSeconds === 'number' && Number.isFinite(ttlSeconds)) {
    if (ttlSeconds < 60) return { valid: false, error: 'ttlSeconds must be at least 60' };
    return { valid: true, value: new Date(Date.now() + ttlSeconds * 1000).toISOString() };
  }
  if (typeof expiresAt === 'string' && expiresAt.trim()) {
    const d = new Date(expiresAt);
    if (Number.isNaN(d.getTime()) || d.getTime() <= Date.now()) {
      return { valid: false, error: 'expiresAt must be a valid future ISO timestamp' };
    }
    return { valid: true, value: d.toISOString() };
  }
  return { valid: true, value: undefined };
}

function isLinkExpired(expiresAt) {
  return Boolean(expiresAt && new Date(expiresAt).getTime() <= Date.now());
}

function formatLinkResponse(row) {
  const clicks = row.clicks ?? 0;
  const maxClicks = row.max_clicks ?? null;
  return {
    slug: row.slug,
    shortUrl: `${BASE_PUBLIC_URL}/${row.slug}`,
    targetUrl: row.target_url,
    title: row.title ?? null,
    tag: row.tag ?? null,
    isActive: row.is_active !== false,
    redirectCode: row.redirect_code === 301 ? 301 : 302,
    clicks,
    maxClicks,
    isMaxed: Boolean(maxClicks && clicks >= maxClicks),
    hasPassword: Boolean(row.password_hash),
    expiresAt: row.expires_at ?? null,
    isExpired: isLinkExpired(row.expires_at),
    createdAt: row.created_at ?? null,
    lastClickedAt: row.last_clicked_at ?? null
  };
}

function toCacheEntry(row) {
  return {
    targetUrl: row.target_url,
    isActive: row.is_active !== false,
    expiresAt: row.expires_at ?? null,
    redirectCode: row.redirect_code === 301 ? 301 : 302,
    clicks: row.clicks ?? 0,
    maxClicks: row.max_clicks ?? null,
    passwordHash: row.password_hash ?? null
  };
}

// --- Supabase Helpers ---
function sbHeaders() {
  return {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };
}

async function sbFetch(pathName, options = {}) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    throw new Error('Supabase environment variables are not configured');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    return await fetch(`${SUPABASE_URL}${pathName}`, {
      ...options,
      signal: controller.signal,
      headers: {
        ...sbHeaders(),
        ...(options.headers || {})
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

const LINK_SELECT = 'slug,target_url,title,tag,is_active,redirect_code,clicks,max_clicks,password_hash,expires_at,created_at,last_clicked_at';

async function insertShortLink({ slug, targetUrl, title, tag, expiresAt, redirectCode, maxClicks, passwordHash }) {
  const payload = {
    slug,
    target_url: targetUrl,
    is_active: true,
    redirect_code: redirectCode === 301 ? 301 : 302
  };
  if (title !== undefined) payload.title = title;
  if (tag !== undefined) payload.tag = tag;
  if (expiresAt !== undefined) payload.expires_at = expiresAt;
  if (maxClicks !== undefined) payload.max_clicks = maxClicks;
  if (passwordHash !== undefined) payload.password_hash = passwordHash;

  return sbFetch('/rest/v1/short_links', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify([payload])
  });
}

// --- Click Analytics Helpers ---
function parseClickMetadata(req) {
  const ua = String(req.headers['user-agent'] || '');
  const rawRef = String(req.headers['referer'] || req.headers['referrer'] || '');
  const ip = String(req.headers['cf-connecting-ip'] || req.ip || req.socket.remoteAddress || 'unknown');
  const today = new Date().toISOString().slice(0, 10);

  // Daily salted hash for unique visitor counting (raw IP is never stored)
  const visitor_hash = crypto
    .createHash('sha256')
    .update(`${ip}|${ua}|${today}|${VISITOR_HASH_SALT}`)
    .digest('hex')
    .slice(0, 32);

  let referrer = 'Direct';
  if (rawRef) {
    try {
      referrer = new URL(rawRef).hostname.replace(/^www\./, '').toLowerCase() || 'Direct';
    } catch {
      referrer = 'Direct';
    }
  }

  const isBot = /bot|crawl|spider|slurp|facebookexternalhit|whatsapp|telegrambot|discordbot|preview|curl|wget|python-requests/i.test(ua);

  let device = 'Desktop';
  if (isBot) device = 'Bot';
  else if (/ipad|tablet|playbook|silk/i.test(ua)) device = 'Tablet';
  else if (/mobile|iphone|ipod|android.*mobile|windows phone/i.test(ua)) device = 'Mobile';

  let os = 'Other';
  if (/windows/i.test(ua)) os = 'Windows';
  else if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/android/i.test(ua)) os = 'Android';
  else if (/mac os x|macintosh/i.test(ua)) os = 'macOS';
  else if (/linux/i.test(ua)) os = 'Linux';

  let browser = 'Other';
  if (/edg\//i.test(ua)) browser = 'Edge';
  else if (/opr\/|opera/i.test(ua)) browser = 'Opera';
  else if (/chrome|crios/i.test(ua)) browser = 'Chrome';
  else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
  else if (/safari/i.test(ua)) browser = 'Safari';

  const country = String(req.headers['cf-ipcountry'] || 'Unknown').toUpperCase().slice(0, 16);
  const city = req.headers['cf-ipcity'] ? String(req.headers['cf-ipcity']).slice(0, 64) : null;

  return { referrer, country, city, device, browser, os, is_bot: isBot, visitor_hash };
}

function logLinkClick(slug, req) {
  const meta = parseClickMetadata(req);

  sbFetch('/rest/v1/rpc/increment_link_click', {
    method: 'POST',
    body: JSON.stringify({ p_slug: slug })
  }).catch((err) => console.error('[Click Increment Error]:', err.message));

  sbFetch('/rest/v1/link_clicks', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify([{ slug, ...meta }])
  }).catch((err) => console.error('[Click Log Error]:', err.message));
}

async function resolveLinkForRedirect(slug) {
  let link = getCachedLink(slug);
  if (link) return { link, error: null };

  const query = `/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}&select=target_url,is_active,expires_at,redirect_code,clicks,max_clicks,password_hash&limit=1`;
  const response = await sbFetch(query, { method: 'GET' });
  if (!response.ok) {
    return { link: null, error: { code: 502, title: 'Service Unavailable', message: 'Could not verify this short link right now.' } };
  }
  const rows = await response.json();
  if (!rows.length || !isValidHttpUrl(rows[0].target_url)) {
    return { link: null, error: { code: 404, title: 'Link Not Found', message: 'No active destination is mapped to this short link.' } };
  }
  link = toCacheEntry(rows[0]);
  setCachedLink(slug, link);
  return { link, error: null };
}

// --- System Routes ---
app.get(['/', '/privacy', '/terms', '/contact'], (req, res) => {
  if (req.path === '/' && !req.accepts('html')) {
    return res.status(200).json({
      status: 'ok',
      service: 'url-shortener-api',
      version: '3.0.0',
      host: BASE_PUBLIC_URL,
      timestamp: new Date().toISOString()
    });
  }
  return res.sendFile(path.join(__dirname, 'home.html'));
});

const healthHandler = (req, res) => {
  const mem = process.memoryUsage();
  res.status(200).json({
    status: 'healthy',
    host: BASE_PUBLIC_URL,
    uptimeSec: Math.floor(process.uptime()),
    rssMB: Math.round(mem.rss / 1024 / 1024),
    heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
    cachedSlugs: urlCache.size,
    envLoaded: Boolean(SUPABASE_URL && SUPABASE_KEY && API_KEYS.length > 0),
    pid: process.pid
  });
};

app.get('/health', healthHandler);
app.get('/api/health', healthHandler);

// --- API Routes ---
app.use('/api', apiLimiter);

// Global Overview Analytics
app.get('/api/analytics/overview', requireAuth, async (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
  try {
    const response = await sbFetch('/rest/v1/rpc/get_global_analytics', {
      method: 'POST',
      body: JSON.stringify({ p_days: days })
    });
    if (!response.ok) {
      const errText = await response.text();
      console.error('[Global Analytics RPC Error]:', response.status, errText);
      return res.status(502).json({ error: 'Global analytics query failed' });
    }
    const data = await response.json();
    if (Array.isArray(data.topLinks)) {
      data.topLinks = data.topLinks.map((row) => ({
        ...formatLinkResponse(row),
        shortUrl: `${BASE_PUBLIC_URL}/${row.slug}`
      }));
    }
    return res.status(200).json(data);
  } catch (err) {
    console.error('[GET /api/analytics/overview]:', err.message);
    return res.status(500).json({ error: 'Failed to load overview analytics' });
  }
});

// Create a single short link
app.post('/api/shorten', requireAuth, async (req, res) => {
  const targetUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  if (!isValidHttpUrl(targetUrl)) {
    return res.status(400).json({ error: 'Invalid or blocked http/https URL' });
  }

  const customSlug = typeof req.body?.slug === 'string' ? req.body.slug.trim() : '';
  if (customSlug && !isValidSlug(customSlug)) {
    return res.status(400).json({ error: 'Invalid or reserved slug (use 3-32 letters, numbers, -, _)' });
  }

  const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 120) : undefined;
  const tagCheck = parseTag(req.body?.tag);
  if (!tagCheck.valid) return res.status(400).json({ error: tagCheck.error });

  const maxCheck = parseMaxClicks(req.body?.maxClicks);
  if (!maxCheck.valid) return res.status(400).json({ error: maxCheck.error });

  const rawPass = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
  if (rawPass && rawPass.length > 64) {
    return res.status(400).json({ error: 'Password must be 64 characters or fewer' });
  }
  const passwordHash = rawPass ? hashLinkPassword(rawPass) : undefined;

  const redirectCode = req.body?.redirectCode === 301 ? 301 : 302;
  const exp = parseExpiration({ expiresAt: req.body?.expiresAt, ttlSeconds: req.body?.ttlSeconds });
  if (!exp.valid) return res.status(400).json({ error: exp.error });

  const maxAttempts = customSlug ? 1 : 3;
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const slug = customSlug || generateSlug(6);
      const response = await insertShortLink({
        slug,
        targetUrl,
        title,
        tag: tagCheck.value,
        expiresAt: exp.value,
        redirectCode,
        maxClicks: maxCheck.value,
        passwordHash
      });

      if (response.status === 409) {
        if (customSlug) return res.status(409).json({ error: 'Slug already exists' });
        continue;
      }
      if (!response.ok) {
        const errText = await response.text();
        console.error('[Supabase Insert Error]:', response.status, errText);
        return res.status(502).json({ error: 'Database insert failed' });
      }

      const rows = await response.json();
      const created = rows[0] || {
        slug,
        target_url: targetUrl,
        title: title ?? null,
        tag: tagCheck.value ?? null,
        is_active: true,
        redirect_code: redirectCode,
        clicks: 0,
        max_clicks: maxCheck.value ?? null,
        password_hash: passwordHash ?? null,
        expires_at: exp.value ?? null
      };

      setCachedLink(created.slug, toCacheEntry(created));
      return res.status(201).json(formatLinkResponse(created));
    }

    return res.status(409).json({ error: 'Could not allocate unique slug, retry request' });
  } catch (err) {
    console.error('[POST /api/shorten]:', err.message);
    return res.status(500).json({ error: 'Failed to create short link' });
  }
});

// Batch create up to 25 short links
app.post('/api/shorten/batch', requireAuth, async (req, res) => {
  const items = Array.isArray(req.body?.links) ? req.body.links : null;
  if (!items || items.length === 0 || items.length > 25) {
    return res.status(400).json({ error: 'Provide a "links" array with 1 to 25 items' });
  }

  const rowsToInsert = [];
  const seenSlugs = new Set();

  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    const targetUrl = typeof item.url === 'string' ? item.url.trim() : '';
    if (!isValidHttpUrl(targetUrl)) {
      return res.status(400).json({ error: `Item at index ${i} has an invalid or blocked URL` });
    }
    const slug = typeof item.slug === 'string' && item.slug.trim() ? item.slug.trim() : generateSlug(6);
    if (!isValidSlug(slug) || seenSlugs.has(slug)) {
      return res.status(400).json({ error: `Item at index ${i} has an invalid, reserved, or duplicate slug` });
    }
    seenSlugs.add(slug);

    const tagCheck = parseTag(item.tag);
    if (!tagCheck.valid) return res.status(400).json({ error: `Item at index ${i}: ${tagCheck.error}` });

    const maxCheck = parseMaxClicks(item.maxClicks);
    if (!maxCheck.valid) return res.status(400).json({ error: `Item at index ${i}: ${maxCheck.error}` });

    const exp = parseExpiration({ expiresAt: item.expiresAt, ttlSeconds: item.ttlSeconds });
    if (!exp.valid) return res.status(400).json({ error: `Item at index ${i}: ${exp.error}` });

    rowsToInsert.push({
      slug,
      target_url: targetUrl,
      title: typeof item.title === 'string' ? item.title.trim().slice(0, 120) : null,
      tag: tagCheck.value ?? null,
      is_active: true,
      redirect_code: item.redirectCode === 301 ? 301 : 302,
      max_clicks: maxCheck.value ?? null,
      expires_at: exp.value ?? null
    });
  }

  try {
    const response = await sbFetch('/rest/v1/short_links', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(rowsToInsert)
    });

    if (response.status === 409) {
      return res.status(409).json({ error: 'One or more slugs already exist' });
    }
    if (!response.ok) {
      const errText = await response.text();
      console.error('[Supabase Batch Insert Error]:', response.status, errText);
      return res.status(502).json({ error: 'Database batch insert failed' });
    }

    const createdRows = await response.json();
    const formatted = createdRows.map((row) => {
      setCachedLink(row.slug, toCacheEntry(row));
      return formatLinkResponse(row);
    });

    return res.status(201).json({ count: formatted.length, links: formatted });
  } catch (err) {
    console.error('[POST /api/shorten/batch]:', err.message);
    return res.status(500).json({ error: 'Batch creation failed' });
  }
});

// List and search short links (paginated + filter + sort + date range)
app.get('/api/links', requireAuth, async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const tag = typeof req.query.tag === 'string' ? req.query.tag.trim().toLowerCase() : '';
  const status = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
  const sort = typeof req.query.sort === 'string' ? req.query.sort.trim().toLowerCase() : 'newest';
  const from = typeof req.query.from === 'string' ? req.query.from.trim() : '';
  const to = typeof req.query.to === 'string' ? req.query.to.trim() : '';

  const orderMap = {
    newest: 'created_at.desc',
    most_clicked: 'clicks.desc,created_at.desc',
    last_clicked: 'last_clicked_at.desc.nullslast,created_at.desc'
  };
  const order = orderMap[sort] || orderMap.newest;

  try {
    let query = `/rest/v1/short_links?select=${LINK_SELECT}&order=${order}&limit=${limit}&offset=${offset}`;
    if (q) {
      const safeQ = q.replace(/[%*,()]/g, '');
      if (safeQ) {
        query += `&or=(slug.ilike.*${encodeURIComponent(safeQ)}*,target_url.ilike.*${encodeURIComponent(safeQ)}*,title.ilike.*${encodeURIComponent(safeQ)}*,tag.ilike.*${encodeURIComponent(safeQ)}*)`;
      }
    }
    if (tag && TAG_REGEX.test(tag)) {
      query += `&tag=eq.${encodeURIComponent(tag)}`;
    }
    const nowIso = encodeURIComponent(new Date().toISOString());
    if (status === 'active') {
      query += `&is_active=eq.true&or=(expires_at.is.null,expires_at.gt.${nowIso})`;
    } else if (status === 'paused') {
      query += `&is_active=eq.false`;
    } else if (status === 'expired') {
      query += `&expires_at=lte.${nowIso}`;
    }

    if (from && !Number.isNaN(Date.parse(from))) {
      query += `&created_at=gte.${encodeURIComponent(new Date(from).toISOString())}`;
    }
    if (to && !Number.isNaN(Date.parse(to))) {
      query += `&created_at=lte.${encodeURIComponent(new Date(to).toISOString())}`;
    }

    const response = await sbFetch(query, {
      method: 'GET',
      headers: { Prefer: 'count=exact' }
    });
    if (!response.ok) {
      const errText = await response.text();
      console.error('[Supabase Query Error]:', response.status, errText);
      return res.status(502).json({ error: 'Database query failed' });
    }

    const rows = await response.json();
    const contentRange = response.headers.get('content-range') || '';
    const totalMatch = contentRange.match(/\/(\d+)$/);

    return res.status(200).json({
      total: totalMatch ? Number(totalMatch[1]) : rows.length,
      limit,
      offset,
      links: rows.map(formatLinkResponse)
    });
  } catch (err) {
    console.error('[GET /api/links]:', err.message);
    return res.status(500).json({ error: 'Failed to list links' });
  }
});

// Detailed per-link analytics via Supabase RPC (24h hourly or 7d/30d/90d daily)
app.get('/api/links/:slug/analytics', requireAuth, async (req, res) => {
  const slug = req.params.slug;
  if (!SLUG_REGEX.test(slug)) {
    return res.status(400).json({ error: 'Invalid slug format' });
  }

  let hours = 168; // default 7d
  if (req.query.hours !== undefined) {
    hours = Math.min(Math.max(Number(req.query.hours) || 24, 1), 2160);
  } else if (req.query.days !== undefined) {
    hours = Math.min(Math.max((Number(req.query.days) || 7) * 24, 24), 2160);
  }

  try {
    const response = await sbFetch('/rest/v1/rpc/get_link_analytics', {
      method: 'POST',
      body: JSON.stringify({ p_slug: slug, p_hours: hours })
    });
    if (!response.ok) {
      const errText = await response.text();
      console.error('[Link Analytics RPC Error]:', response.status, errText);
      return res.status(502).json({ error: 'Analytics query failed' });
    }
    const data = await response.json();
    return res.status(200).json(data);
  } catch (err) {
    console.error('[GET /api/links/:slug/analytics]:', err.message);
    return res.status(500).json({ error: 'Failed to load analytics' });
  }
});

// Update an existing short link
app.patch('/api/links/:slug', requireAuth, async (req, res) => {
  const slug = req.params.slug;
  if (!SLUG_REGEX.test(slug)) {
    return res.status(400).json({ error: 'Invalid slug format' });
  }

  const updates = {};
  if (req.body?.url !== undefined) {
    const targetUrl = typeof req.body.url === 'string' ? req.body.url.trim() : '';
    if (!isValidHttpUrl(targetUrl)) {
      return res.status(400).json({ error: 'Invalid or blocked http/https URL' });
    }
    updates.target_url = targetUrl;
  }
  if (req.body?.title !== undefined) {
    updates.title = req.body.title === null ? null : String(req.body.title).trim().slice(0, 120);
  }
  if (req.body?.tag !== undefined) {
    const tagCheck = parseTag(req.body.tag);
    if (!tagCheck.valid) return res.status(400).json({ error: tagCheck.error });
    updates.tag = tagCheck.value;
  }
  if (req.body?.maxClicks !== undefined) {
    const maxCheck = parseMaxClicks(req.body.maxClicks);
    if (!maxCheck.valid) return res.status(400).json({ error: maxCheck.error });
    updates.max_clicks = maxCheck.value;
  }
  if (req.body?.password !== undefined) {
    if (req.body.password === null || req.body.password === '') {
      updates.password_hash = null;
    } else {
      const rawPass = String(req.body.password).trim();
      if (rawPass.length > 64) return res.status(400).json({ error: 'Password must be 64 characters or fewer' });
      updates.password_hash = hashLinkPassword(rawPass);
    }
  }
  if (req.body?.isActive !== undefined) {
    if (typeof req.body.isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive must be a boolean' });
    }
    updates.is_active = req.body.isActive;
  }
  if (req.body?.redirectCode !== undefined) {
    if (![301, 302].includes(req.body.redirectCode)) {
      return res.status(400).json({ error: 'redirectCode must be 301 or 302' });
    }
    updates.redirect_code = req.body.redirectCode;
  }
  if (req.body?.expiresAt !== undefined || req.body?.ttlSeconds !== undefined) {
    const exp = parseExpiration({ expiresAt: req.body.expiresAt, ttlSeconds: req.body.ttlSeconds });
    if (!exp.valid) return res.status(400).json({ error: exp.error });
    updates.expires_at = exp.value;
  }

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: 'No valid fields provided for update' });
  }

  try {
    const response = await sbFetch(`/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(updates)
    });
    if (!response.ok) {
      return res.status(502).json({ error: 'Database update failed' });
    }
    const rows = await response.json();
    if (!rows.length) {
      return res.status(404).json({ error: 'Short link not found' });
    }

    const updated = rows[0];
    setCachedLink(updated.slug, toCacheEntry(updated));
    return res.status(200).json(formatLinkResponse(updated));
  } catch (err) {
    console.error('[PATCH /api/links/:slug]:', err.message);
    return res.status(500).json({ error: 'Failed to update short link' });
  }
});

// Delete a short link
app.delete('/api/links/:slug', requireAuth, async (req, res) => {
  const slug = req.params.slug;
  if (!SLUG_REGEX.test(slug)) {
    return res.status(400).json({ error: 'Invalid slug format' });
  }

  try {
    const response = await sbFetch(`/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=representation' }
    });
    if (!response.ok) {
      return res.status(502).json({ error: 'Database delete failed' });
    }
    const rows = await response.json();
    deleteCachedLink(slug);

    if (!rows.length) {
      return res.status(404).json({ error: 'Short link not found' });
    }
    return res.status(200).json({ deleted: true, slug });
  } catch (err) {
    console.error('[DELETE /api/links/:slug]:', err.message);
    return res.status(500).json({ error: 'Failed to delete short link' });
  }
});

// Flush in-memory cache
app.post('/api/cache/clear', requireAuth, (req, res) => {
  const cleared = urlCache.size;
  urlCache.clear();
  return res.status(200).json({ cleared });
});

// Protected link stats endpoint
app.get('/api/stats/:slug', requireAuth, async (req, res) => {
  const slug = req.params.slug;
  if (!SLUG_REGEX.test(slug)) {
    return res.status(400).json({ error: 'Invalid slug format' });
  }

  try {
    const query = `/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}&select=${LINK_SELECT}&limit=1`;
    const response = await sbFetch(query, { method: 'GET' });
    if (!response.ok) {
      return res.status(502).json({ error: 'Database lookup failed' });
    }
    const rows = await response.json();
    if (!rows.length) {
      return res.status(404).json({ error: 'Short link not found' });
    }
    return res.status(200).json(formatLinkResponse(rows[0]));
  } catch (err) {
    console.error('[GET /api/stats/:slug]:', err.message);
    return res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// Dashboard UI (must stay above app.get('/:slug', ...))
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard.html'));
});

// --- Redirect Endpoints ---
app.get('/:slug', redirectLimiter, async (req, res) => {
  const slug = req.params.slug;
  if (!isValidSlug(slug)) {
    return sendErrorPage(res, 404, 'Link Not Found', 'The requested short link does not exist.');
  }

  try {
    const { link, error } = await resolveLinkForRedirect(slug);
    if (error) return sendErrorPage(res, error.code, error.title, error.message);

    if (!link.isActive || isLinkExpired(link.expiresAt)) {
      const reason = isLinkExpired(link.expiresAt)
        ? 'This short link has expired.'
        : 'This short link is currently paused.';
      return sendErrorPage(res, 410, 'Link Unavailable', reason);
    }

    if (link.maxClicks && link.clicks >= link.maxClicks) {
      return sendErrorPage(res, 410, 'Click Limit Reached', 'This short link has reached its maximum number of visits.');
    }

    if (link.passwordHash) {
      return res.status(200).set('Cache-Control', 'no-store').type('html').send(renderPasswordHtml({ slug }));
    }

    link.clicks += 1;
    logLinkClick(slug, req);
    return res.redirect(link.redirectCode, link.targetUrl);
  } catch (err) {
    console.error('[GET /:slug]:', err.message);
    return sendErrorPage(res, 500, 'Redirect Error', 'Something went wrong while resolving this link.');
  }
});

// Password unlock handler for protected short links
app.post('/:slug', unlockLimiter, async (req, res) => {
  const slug = req.params.slug;
  if (!isValidSlug(slug)) {
    return sendErrorPage(res, 404, 'Link Not Found', 'The requested short link does not exist.');
  }

  try {
    const { link, error } = await resolveLinkForRedirect(slug);
    if (error) return sendErrorPage(res, error.code, error.title, error.message);

    if (!link.isActive || isLinkExpired(link.expiresAt)) {
      return sendErrorPage(res, 410, 'Link Unavailable', 'This short link is no longer active.');
    }
    if (link.maxClicks && link.clicks >= link.maxClicks) {
      return sendErrorPage(res, 410, 'Click Limit Reached', 'This short link has reached its maximum number of visits.');
    }

    if (link.passwordHash) {
      const submitted = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!verifyLinkPassword(submitted, link.passwordHash)) {
        return res
          .status(401)
          .set('Cache-Control', 'no-store')
          .type('html')
          .send(renderPasswordHtml({ slug, error: 'Incorrect password. Please try again.' }));
      }
    }

    link.clicks += 1;
    logLinkClick(slug, req);
    return res.redirect(302, link.targetUrl);
  } catch (err) {
    console.error('[POST /:slug]:', err.message);
    return sendErrorPage(res, 500, 'Redirect Error', 'Something went wrong while verifying this link.');
  }
});

// --- Fallbacks & Error Handling ---
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not Found', path: req.originalUrl });
  }
  return sendErrorPage(res, 404, 'Page Not Found', 'We could not find what you were looking for.');
});

app.use((err, req, res, next) => {
  console.error('[Express Error]:', err.message);
  const status = err.status || 500;
  if (req.path.startsWith('/api/') || (req.accepts('json') && !req.accepts('html'))) {
    return res.status(status).json({ error: err.message || 'Internal Server Error' });
  }
  return sendErrorPage(res, status, 'Server Error', 'An unexpected error occurred on our end.');
});

process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection]:', reason);
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`URL Shortener API v3.0 listening on 0.0.0.0:${PORT} (${BASE_PUBLIC_URL})`);
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down gracefully...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
