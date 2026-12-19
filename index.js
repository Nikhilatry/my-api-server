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

// --- Configuration ---
const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 25590);
const API_KEY = process.env.API_KEY || '';
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';
const BASE_PUBLIC_URL = (process.env.BASE_PUBLIC_URL || 'https://s.pcmb.qzz.io').replace(/\/+$/, '');
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const CANONICAL_REDIRECT = process.env.CANONICAL_REDIRECT === 'true';
const ERROR_IMAGE_URL = process.env.ERROR_IMAGE_URL || 'https://static.pcmb.qzz.io/404-robot.jpeg';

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

// --- Error Handling ---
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

// --- Helpers ---
function requireAuth(req, res, next) {
  if (!API_KEY) {
    return res.status(503).json({ error: 'Server API_KEY is not configured' });
  }
  const authHeader = req.headers.authorization || '';
  const expected = `Bearer ${API_KEY}`;
  const a = Buffer.from(authHeader);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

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
  return {
    slug: row.slug,
    shortUrl: `${BASE_PUBLIC_URL}/${row.slug}`,
    targetUrl: row.target_url,
    title: row.title ?? null,
    isActive: row.is_active !== false,
    redirectCode: row.redirect_code === 301 ? 301 : 302,
    clicks: row.clicks ?? 0,
    expiresAt: row.expires_at ?? null,
    isExpired: isLinkExpired(row.expires_at),
    createdAt: row.created_at ?? null,
    lastClickedAt: row.last_clicked_at ?? null
  };
}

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

async function insertShortLink({ slug, targetUrl, title, expiresAt, redirectCode }) {
  const payload = {
    slug,
    target_url: targetUrl,
    is_active: true,
    redirect_code: redirectCode === 301 ? 301 : 302
  };
  if (title !== undefined) payload.title = title;
  if (expiresAt !== undefined) payload.expires_at = expiresAt;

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

  return { referrer, country, city, device, browser, os, is_bot: isBot };
}

function logLinkClick(slug, req) {
  const meta = parseClickMetadata(req);

  // 1. Increment total counter (existing RPC)
  sbFetch('/rest/v1/rpc/increment_link_click', {
    method: 'POST',
    body: JSON.stringify({ p_slug: slug })
  }).catch((err) => console.error('[Click Increment Error]:', err.message));

  // 2. Insert detailed click event
  sbFetch('/rest/v1/link_clicks', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify([{ slug, ...meta }])
  }).catch((err) => console.error('[Click Log Error]:', err.message));
}

// --- System Routes ---
app.get(['/', '/privacy', '/terms', '/contact'], (req, res) => {
  if (req.path === '/' && !req.accepts('html')) {
    return res.status(200).json({
      status: 'ok',
      service: 'url-shortener-api',
      version: '2.1.0',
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
    envLoaded: Boolean(SUPABASE_URL && SUPABASE_KEY && API_KEY),
    pid: process.pid
  });
};

app.get('/health', healthHandler);
app.get('/api/health', healthHandler);

// --- API Routes ---
app.use('/api', apiLimiter);

// Create a single short link
app.post('/api/shorten', requireAuth, async (req, res) => {
  const targetUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  if (!isValidHttpUrl(targetUrl)) {
    return res.status(400).json({ error: 'Invalid or blocked http/https URL' });
  }

  const customSlug = typeof req.body?.slug === 'string' ? req.body.slug.trim() : '';
  if (customSlug && !isValidSlug(customSlug)) {
    return res.status(400).json({
      error: 'Invalid or reserved slug (use 3-32 letters, numbers, -, _)'
    });
  }

  const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 120) : undefined;
  const redirectCode = req.body?.redirectCode === 301 ? 301 : 302;
  const exp = parseExpiration({ expiresAt: req.body?.expiresAt, ttlSeconds: req.body?.ttlSeconds });
  if (!exp.valid) {
    return res.status(400).json({ error: exp.error });
  }

  const maxAttempts = customSlug ? 1 : 3;
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const slug = customSlug || generateSlug(6);
      const response = await insertShortLink({
        slug,
        targetUrl,
        title,
        expiresAt: exp.value,
        redirectCode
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
        is_active: true,
        redirect_code: redirectCode,
        expires_at: exp.value ?? null
      };

      setCachedLink(created.slug, {
        targetUrl: created.target_url,
        isActive: created.is_active !== false,
        expiresAt: created.expires_at ?? null,
        redirectCode: created.redirect_code === 301 ? 301 : 302
      });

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

    const exp = parseExpiration({ expiresAt: item.expiresAt, ttlSeconds: item.ttlSeconds });
    if (!exp.valid) {
      return res.status(400).json({ error: `Item at index ${i}: ${exp.error}` });
    }

    rowsToInsert.push({
      slug,
      target_url: targetUrl,
      title: typeof item.title === 'string' ? item.title.trim().slice(0, 120) : null,
      is_active: true,
      redirect_code: item.redirectCode === 301 ? 301 : 302,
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
      setCachedLink(row.slug, {
        targetUrl: row.target_url,
        isActive: row.is_active !== false,
        expiresAt: row.expires_at ?? null,
        redirectCode: row.redirect_code === 301 ? 301 : 302
      });
      return formatLinkResponse(row);
    });

    return res.status(201).json({ count: formatted.length, links: formatted });
  } catch (err) {
    console.error('[POST /api/shorten/batch]:', err.message);
    return res.status(500).json({ error: 'Batch creation failed' });
  }
});

// List and search short links (paginated + optional date range)
app.get('/api/links', requireAuth, async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const from = typeof req.query.from === 'string' ? req.query.from.trim() : '';
  const to = typeof req.query.to === 'string' ? req.query.to.trim() : '';

  try {
    let query = `/rest/v1/short_links?select=slug,target_url,title,is_active,redirect_code,clicks,expires_at,created_at,last_clicked_at&order=created_at.desc&limit=${limit}&offset=${offset}`;
    if (q) {
      const safeQ = q.replace(/[%*,()]/g, '');
      if (safeQ) {
        query += `&or=(slug.ilike.*${encodeURIComponent(safeQ)}*,target_url.ilike.*${encodeURIComponent(safeQ)}*,title.ilike.*${encodeURIComponent(safeQ)}*)`;
      }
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

// Detailed click analytics for a slug (7, 30, or 90 days)
app.get('/api/links/:slug/analytics', requireAuth, async (req, res) => {
  const slug = req.params.slug;
  if (!SLUG_REGEX.test(slug)) {
    return res.status(400).json({ error: 'Invalid slug format' });
  }

  const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  try {
    const query = `/rest/v1/link_clicks?slug=eq.${encodeURIComponent(slug)}&clicked_at=gte.${encodeURIComponent(since)}&select=clicked_at,referrer,country,device,browser,os,is_bot&order=clicked_at.asc&limit=5000`;
    const response = await sbFetch(query, { method: 'GET' });
    if (!response.ok) {
      return res.status(502).json({ error: 'Analytics query failed' });
    }

    const rows = await response.json();

    const dailyMap = new Map();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      dailyMap.set(d, 0);
    }

    const tally = (map, key) => map.set(key, (map.get(key) || 0) + 1);
    const referrers = new Map();
    const countries = new Map();
    const devices = new Map();
    const browsers = new Map();
    const osMap = new Map();
    let botClicks = 0;

    for (const r of rows) {
      const day = String(r.clicked_at || '').slice(0, 10);
      if (dailyMap.has(day)) dailyMap.set(day, dailyMap.get(day) + 1);
      if (r.is_bot) botClicks += 1;
      tally(referrers, r.referrer || 'Direct');
      tally(countries, r.country || 'Unknown');
      tally(devices, r.device || 'Desktop');
      tally(browsers, r.browser || 'Other');
      tally(osMap, r.os || 'Other');
    }

    const toTop = (map, limit = 6) =>
      [...map.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([name, count]) => ({ name, count }));

    return res.status(200).json({
      slug,
      days,
      totalInRange: rows.length,
      humanClicks: rows.length - botClicks,
      botClicks,
      daily: [...dailyMap.entries()].map(([date, clicks]) => ({ date, clicks })),
      referrers: toTop(referrers),
      countries: toTop(countries),
      devices: toTop(devices),
      browsers: toTop(browsers),
      os: toTop(osMap)
    });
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
    setCachedLink(updated.slug, {
      targetUrl: updated.target_url,
      isActive: updated.is_active !== false,
      expiresAt: updated.expires_at ?? null,
      redirectCode: updated.redirect_code === 301 ? 301 : 302
    });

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

// Public link stats endpoint
app.get('/api/stats/:slug', async (req, res) => {
  const slug = req.params.slug;
  if (!SLUG_REGEX.test(slug)) {
    return res.status(400).json({ error: 'Invalid slug format' });
  }

  try {
    const query = `/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}&select=slug,target_url,title,is_active,redirect_code,clicks,expires_at,created_at,last_clicked_at&limit=1`;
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

// --- Redirect Endpoint ---
app.get('/:slug', redirectLimiter, async (req, res) => {
  const slug = req.params.slug;
  if (!isValidSlug(slug)) {
    return sendErrorPage(res, 404, 'Link Not Found', 'The requested short link does not exist.');
  }

  try {
    let link = getCachedLink(slug);

    if (!link) {
      const query = `/rest/v1/short_links?slug=eq.${encodeURIComponent(slug)}&select=target_url,is_active,expires_at,redirect_code&limit=1`;
      const response = await sbFetch(query, { method: 'GET' });
      if (!response.ok) {
        return sendErrorPage(res, 502, 'Service Unavailable', 'Could not verify this short link right now.');
      }
      const rows = await response.json();
      if (!rows.length || !isValidHttpUrl(rows[0].target_url)) {
        return sendErrorPage(res, 404, 'Link Not Found', 'No active destination is mapped to this short link.');
      }
      link = {
        targetUrl: rows[0].target_url,
        isActive: rows[0].is_active !== false,
        expiresAt: rows[0].expires_at ?? null,
        redirectCode: rows[0].redirect_code === 301 ? 301 : 302
      };
      setCachedLink(slug, link);
    }

    if (!link.isActive || isLinkExpired(link.expiresAt)) {
      const reason = isLinkExpired(link.expiresAt)
        ? 'This short link has expired.'
        : 'This short link is currently paused.';
      return sendErrorPage(res, 410, 'Link Unavailable', reason);
    }

    // Fire-and-forget click increment + analytics log
    logLinkClick(slug, req);

    return res.redirect(link.redirectCode, link.targetUrl);
  } catch (err) {
    console.error('[GET /:slug]:', err.message);
    return sendErrorPage(res, 500, 'Redirect Error', 'Something went wrong while resolving this link.');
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
  console.log(`URL Shortener API v2.1 listening on 0.0.0.0:${PORT} (${BASE_PUBLIC_URL})`);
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
