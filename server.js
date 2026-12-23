/**
 * Production & Development Node.js Server (ES Module Version)
 *
 * 1. Serves the REST API (/api/health, /api/balance, /api/proxies, /api/acquire)
 *    with dual authentication:
 *      - Internal team: Authorization: Bearer <MTROXY_API_TOKEN> (uses server PROXY6_API_KEY)
 *      - Partner team:  X-Proxy6-Key: <their_proxy6_api_key>
 * 2. Serves the restricted CORS Proxy (/proxy?url=...) for px6.link / proxy6.net
 * 3. Serves the React Frontend (Vite middleware in --dev mode, static dist/ in production)
 */

import http from 'http';
import https from 'https';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const IS_DEV = process.argv.includes('--dev');

const DIST_DIR = path.resolve(
  __dirname,
  fs.existsSync(path.join(__dirname, 'dist')) ? 'dist' : 'build'
);

const PROXY6_HOST = 'px6.link';
const ALLOWED_PROXY_HOSTS = new Set(['px6.link', 'proxy6.net']);
const UPSTREAM_TIMEOUT_MS = 15000;
const MAX_BODY_BYTES = 16 * 1024;
const MIN_PROXY6_INTERVAL_MS = 450;
const RATE_LIMIT_BACKOFF_MS = [1100, 2200, 3500, 5000];
const UPSTREAM_USER_AGENT = 'Proxy6-Automator/1.0';

const ALLOWED_VERSIONS = new Set(['3', '4', '6']);
const ALLOWED_TYPES = new Set(['auto', 'http', 'socks']);
const ALLOWED_STATES = new Set(['active', 'expired', 'expiring', 'all']);
const COUNTRY_RE = /^[a-z]{2}$/;
const API_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Global outbound throttle queue so all calls to Proxy6 stay safely under 3 req/sec
let proxy6QueueTail = Promise.resolve();
let lastProxy6CallAt = 0;

const scheduleProxy6Slot = () => {
  const slot = proxy6QueueTail.then(async () => {
    const now = Date.now();
    const waitMs = Math.max(0, lastProxy6CallAt + MIN_PROXY6_INTERVAL_MS - now);
    if (waitMs > 0) {
      await delay(waitMs);
    }
    lastProxy6CallAt = Date.now();
  });
  proxy6QueueTail = slot.catch(() => {});
  return slot;
};

const parseRetryAfterMs = (headerVal, attempt) => {
  if (headerVal) {
    const seconds = Number(headerVal);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(10000, Math.max(1000, Math.ceil(seconds * 1000)));
    }
    const dateMs = Date.parse(String(headerVal));
    if (Number.isFinite(dateMs)) {
      const diff = dateMs - Date.now();
      if (diff > 0) return Math.min(10000, Math.max(1000, diff));
    }
  }
  return RATE_LIMIT_BACKOFF_MS[attempt] || 5000;
};

const getConfiguredTokens = () => {
  const combined = [process.env.MTROXY_API_TOKEN || '', process.env.MTROXY_API_TOKENS || ''].join(',');
  return combined
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
};

const getAllowedOrigins = () => {
  return (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
};

const constantTimeEqual = (a, b) => {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
};

const applySecurityHeaders = (res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
};

const applyCorsHeaders = (req, res) => {
  const origin = req.headers.origin;
  if (!origin) return;

  const allowedOrigins = getAllowedOrigins();
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host;
  let sameHost = false;
  if (hostHeader) {
    try {
      const originUrl = new URL(origin);
      sameHost = originUrl.host === String(hostHeader).split(',')[0].trim();
    } catch {
      sameHost = false;
    }
  }

  if (sameHost || allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Proxy6-Key');
  }
};

const sendJson = (res, statusCode, payload, extraHeaders = {}) => {
  if (res.headersSent) return;
  applySecurityHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
};

const sendText = (res, statusCode, text) => {
  if (res.headersSent) return;
  applySecurityHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(text);
};

const readJsonBody = (req) => {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy();
        const err = new Error('Request body too large (max 16 KB).');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('Request body must be a JSON object.');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON in request body.');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', () => {
      const err = new Error('Failed to read request body.');
      err.statusCode = 400;
      reject(err);
    });
  });
};

/**
 * Dual authentication resolver:
 * 1) Authorization: Bearer <token>  -> validates against MTROXY_API_TOKEN(S), uses server PROXY6_API_KEY
 * 2) X-Proxy6-Key: <key>            -> validates format, uses caller's own Proxy6 API key
 */
const resolveAuth = (req) => {
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  const partnerKeyHeader = typeof req.headers['x-proxy6-key'] === 'string' ? req.headers['x-proxy6-key'].trim() : '';

  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return { ok: false, status: 401, error: 'Invalid Authorization header format. Use: Bearer <token>.' };
    }
    const providedToken = match[1].trim();
    const configuredTokens = getConfiguredTokens();
    if (configuredTokens.length === 0) {
      return { ok: false, status: 503, error: 'Token authentication is not configured on this server.' };
    }
    const isValid = configuredTokens.some((expected) => constantTimeEqual(providedToken, expected));
    if (!isValid) {
      return { ok: false, status: 401, error: 'Invalid API token.' };
    }
    const serverProxy6Key = (process.env.PROXY6_API_KEY || '').trim();
    if (!serverProxy6Key) {
      return { ok: false, status: 503, error: 'Server PROXY6_API_KEY is not configured.' };
    }
    if (!API_KEY_RE.test(serverProxy6Key)) {
      return { ok: false, status: 503, error: 'Server PROXY6_API_KEY format is invalid.' };
    }
    return { ok: true, apiKey: serverProxy6Key, authMode: 'token' };
  }

  if (partnerKeyHeader) {
    if (!API_KEY_RE.test(partnerKeyHeader)) {
      return { ok: false, status: 400, error: 'Invalid X-Proxy6-Key header format.' };
    }
    return { ok: true, apiKey: partnerKeyHeader, authMode: 'proxy6_key' };
  }

  return {
    ok: false,
    status: 401,
    error: 'Authentication required. Send "Authorization: Bearer <token>" or "X-Proxy6-Key: <key>".',
  };
};

const fetchUpstreamOnce = (urlObj) => {
  return new Promise((resolve, reject) => {
    const req = https.get(
      urlObj,
      {
        timeout: UPSTREAM_TIMEOUT_MS,
        headers: {
          Accept: 'application/json',
          'User-Agent': UPSTREAM_USER_AGENT,
        },
      },
      (upstreamRes) => {
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          resolve({
            statusCode: upstreamRes.statusCode || 500,
            headers: upstreamRes.headers || {},
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Upstream Proxy6 request timed out.'));
    });

    req.on('error', (e) => {
      const err = new Error(e.message || 'Upstream Proxy6 request failed.');
      err.statusCode = 502;
      reject(err);
    });
  });
};

const fetchUpstreamWithRetry = async (urlObj) => {
  for (let attempt = 0; attempt <= RATE_LIMIT_BACKOFF_MS.length; attempt++) {
    await scheduleProxy6Slot();
    const res = await fetchUpstreamOnce(urlObj);

    if (res.statusCode === 429) {
      if (attempt < RATE_LIMIT_BACKOFF_MS.length) {
        const waitMs = parseRetryAfterMs(res.headers['retry-after'], attempt);
        await delay(waitMs);
        continue;
      }
      const retryAfterSeconds = Math.ceil(parseRetryAfterMs(res.headers['retry-after'], attempt) / 1000);
      const err = new Error('Proxy6 rate limit reached (HTTP 429). Please wait a moment and try again.');
      err.statusCode = 429;
      err.retryAfterSeconds = retryAfterSeconds;
      throw err;
    }

    return res;
  }
};

const fetchJsonHttps = async (urlObj) => {
  const upstreamRes = await fetchUpstreamWithRetry(urlObj);
  if (upstreamRes.statusCode < 200 || upstreamRes.statusCode >= 300) {
    const err = new Error(`Upstream Proxy6 HTTP ${upstreamRes.statusCode}`);
    err.statusCode = 502;
    throw err;
  }
  try {
    return JSON.parse(upstreamRes.body);
  } catch {
    const err = new Error('Upstream Proxy6 returned invalid JSON.');
    err.statusCode = 502;
    throw err;
  }
};

const callProxy6 = (apiKey, method = '', params = {}) => {
  const safeMethod = method ? `/${encodeURIComponent(method)}` : '';
  const urlObj = new URL(`https://${PROXY6_HOST}/api/${encodeURIComponent(apiKey)}${safeMethod}`);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      urlObj.searchParams.set(key, String(value));
    }
  });
  urlObj.searchParams.set('_t', String(Date.now()));
  return fetchJsonHttps(urlObj);
};

const formatProxyOutput = (proxy, extra = {}) => ({
  id: String(proxy.id || ''),
  host: String(proxy.host || ''),
  port: String(proxy.port || ''),
  user: String(proxy.user || ''),
  pass: String(proxy.pass || ''),
  ip: String(proxy.ip || ''),
  type: String(proxy.type || ''),
  country: String(proxy.country || ''),
  version: proxy.version ? String(proxy.version) : undefined,
  active: proxy.active === '1' || proxy.active === 1,
  date: proxy.date || undefined,
  dateEnd: proxy.date_end || undefined,
  descr: proxy.descr || '',
  formatted: `${proxy.host}:${proxy.port}:${proxy.user}:${proxy.pass}`,
  ...extra,
});

const parseAcquireParams = (body) => {
  const rawCount = body.count === undefined ? 1 : Number(body.count);
  if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > 100) {
    return { ok: false, error: 'count must be an integer between 1 and 100.' };
  }

  const rawPeriod = body.period === undefined ? 7 : Number(body.period);
  if (!Number.isInteger(rawPeriod) || rawPeriod < 1 || rawPeriod > 365) {
    return { ok: false, error: 'period must be an integer between 1 and 365.' };
  }

  const country = body.country === undefined ? 'br' : String(body.country).trim().toLowerCase();
  if (!COUNTRY_RE.test(country)) {
    return { ok: false, error: 'country must be a 2-letter lowercase ISO code (e.g. "br", "us").' };
  }

  const version = body.version === undefined ? '4' : String(body.version).trim();
  if (!ALLOWED_VERSIONS.has(version)) {
    return { ok: false, error: 'version must be one of "3" (IPv4 Shared), "4" (IPv4), or "6" (IPv6).' };
  }

  const type = body.type === undefined ? 'auto' : String(body.type).trim().toLowerCase();
  if (!ALLOWED_TYPES.has(type)) {
    return { ok: false, error: 'type must be one of "auto", "http", or "socks".' };
  }

  const description = body.description === undefined ? '' : String(body.description).trim();
  if (description.length > 50) {
    return { ok: false, error: 'description must be 50 characters or fewer.' };
  }

  const autoProlong = body.autoProlong === undefined ? false : Boolean(body.autoProlong);

  const rawMaxReuse = body.maxReuse === undefined ? 3 : Number(body.maxReuse);
  if (!Number.isInteger(rawMaxReuse) || rawMaxReuse < 1 || rawMaxReuse > 10) {
    return { ok: false, error: 'maxReuse must be an integer between 1 and 10.' };
  }

  return {
    ok: true,
    config: {
      count: rawCount,
      period: rawPeriod,
      country,
      version,
      type,
      description,
      autoProlong,
      maxReuse: rawMaxReuse,
    },
  };
};

const handleApiRequest = async (req, res, parsedUrl) => {
  applyCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    applySecurityHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';

  // 1. Public liveness check
  if (pathname === '/api/health') {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, OPTIONS' });
    }
    return sendJson(res, 200, { status: 'ok' });
  }

  // All remaining /api/* routes require auth
  const auth = resolveAuth(req);
  if (!auth.ok) {
    return sendJson(res, auth.status, { status: 'error', error: auth.error });
  }

  try {
    // 2. Balance endpoint
    if (pathname === '/api/balance') {
      if (req.method !== 'GET') {
        return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, OPTIONS' });
      }
      const data = await callProxy6(auth.apiKey);
      if (data.status !== 'yes') {
        return sendJson(res, 400, {
          status: 'error',
          error: data.error || 'Failed to fetch balance from Proxy6.',
        });
      }
      return sendJson(res, 200, {
        status: 'ok',
        authMode: auth.authMode,
        balance: data.balance,
        currency: data.currency,
        formatted: `${data.balance} ${data.currency}`,
      });
    }

    // 3. List proxies endpoint
    if (pathname === '/api/proxies') {
      if (req.method !== 'GET') {
        return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, OPTIONS' });
      }
      const state = (parsedUrl.searchParams.get('state') || 'active').toLowerCase();
      if (!ALLOWED_STATES.has(state)) {
        return sendJson(res, 400, {
          status: 'error',
          error: 'state must be one of "active", "expired", "expiring", or "all".',
        });
      }
      const data = await callProxy6(auth.apiKey, 'getproxy', { state, limit: 1000 });
      if (data.status !== 'yes') {
        return sendJson(res, 400, {
          status: 'error',
          error: data.error || 'Failed to fetch proxies from Proxy6.',
        });
      }
      const list = data.list ? Object.values(data.list).map((p) => formatProxyOutput(p)) : [];
      return sendJson(res, 200, {
        status: 'ok',
        authMode: auth.authMode,
        count: list.length,
        proxies: list,
      });
    }

    // 4. Smart acquire (reuse under maxReuse, else buy remaining)
    if (pathname === '/api/acquire') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST, OPTIONS' });
      }

      const body = await readJsonBody(req);
      const parsed = parseAcquireParams(body);
      if (!parsed.ok) {
        return sendJson(res, 400, { status: 'error', error: parsed.error });
      }

      const cfg = parsed.config;
      const warnings = [];
      const acquired = [];
      let reusedCount = 0;
      let purchasedCount = 0;
      let orderId = null;
      let latestBalance = null;

      // Fetch active inventory (also includes balance & currency, saving an extra rate-limited call)
      const inventoryRes = await callProxy6(auth.apiKey, 'getproxy', { state: 'active', limit: 1000 });
      if (inventoryRes.status !== 'yes') {
        return sendJson(res, 400, {
          status: 'error',
          error: inventoryRes.error || 'Failed to read active proxy inventory.',
        });
      }
      if (inventoryRes.balance !== undefined) {
        latestBalance = `${inventoryRes.balance} ${inventoryRes.currency}`;
      }
      const currentBalanceNum = parseFloat(inventoryRes.balance || '0') || 0;

      const inventory = inventoryRes.list ? Object.values(inventoryRes.list) : [];
      const nowUnix = Math.floor(Date.now() / 1000);

      const candidates = inventory.filter((p) => {
        const pCountry = String(p.country || '').toLowerCase();
        const pType = String(p.type || '').toLowerCase();
        const isV6 = String(p.ip || '').includes(':');
        const configIsV6 = cfg.version === '6';
        const matchesVersion = p.version
          ? String(p.version) === cfg.version
          : isV6 === configIsV6;
        const matchesType = pType === cfg.type || pType === 'auto' || cfg.type === 'auto';
        const isActive = p.active === '1' || p.active === 1;
        const isNotExpired = p.unixtime_end ? Number(p.unixtime_end) > nowUnix : true;
        return matchesVersion && pCountry === cfg.country && matchesType && isActive && isNotExpired;
      });

      candidates.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));

      const usageRegex = new RegExp(`\\b(\\d+)\\/${cfg.maxReuse}\\b`);
      let needed = cfg.count;

      for (const proxy of candidates) {
        if (needed <= 0) break;

        const match = proxy.descr ? String(proxy.descr).match(usageRegex) : null;
        const currentUsage = match ? parseInt(match[1], 10) : 0;

        if (currentUsage < cfg.maxReuse) {
          const newUsage = currentUsage + 1;
          let newDescr = '';
          if (proxy.descr && usageRegex.test(String(proxy.descr))) {
            newDescr = String(proxy.descr).replace(usageRegex, `${newUsage}/${cfg.maxReuse}`);
          } else {
            newDescr = proxy.descr
              ? `${String(proxy.descr).trim()} ${newUsage}/${cfg.maxReuse}`
              : `${cfg.description} ${newUsage}/${cfg.maxReuse}`.trim();
          }

          const updateRes = await callProxy6(auth.apiKey, 'setdescr', {
            ids: proxy.id,
            new: newDescr,
          });

          if (updateRes.status !== 'yes') {
            warnings.push(`Skipped proxy ${proxy.host}:${proxy.port}: failed to update usage tag.`);
            continue;
          }

          acquired.push(
            formatProxyOutput(
              { ...proxy, descr: newDescr },
              { usage: newUsage, maxReuse: cfg.maxReuse, source: 'reused' }
            )
          );
          reusedCount++;
          needed--;
        }
      }

      // Buy remaining proxies
      if (needed > 0) {
        try {
          const priceRes = await callProxy6(auth.apiKey, 'getprice', {
            count: needed,
            period: cfg.period,
            version: cfg.version,
          });
          const estimatedCost = priceRes.status === 'yes' ? Number(priceRes.price) || 0 : 0;
          if (estimatedCost > 0 && currentBalanceNum < estimatedCost && currentBalanceNum > 0) {
            warnings.push(`Low balance: estimated cost ~${estimatedCost}, available ${currentBalanceNum}.`);
          }
        } catch (priceErr) {
          if (priceErr && priceErr.statusCode === 429) throw priceErr;
          warnings.push('Could not fetch current price; proceeding with purchase.');
        }

        const initDescr = `${cfg.description} 1/${cfg.maxReuse}`.trim();
        const buyParams = {
          count: needed,
          period: cfg.period,
          country: cfg.country,
          version: cfg.version,
          type: cfg.type,
          descr: initDescr,
        };
        if (cfg.autoProlong) {
          buyParams.auto_prolong = 1;
        }

        const buyRes = await callProxy6(auth.apiKey, 'buy', buyParams);
        if (buyRes.status === 'yes' && buyRes.list) {
          orderId = buyRes.order_id || null;
          const boughtList = Object.values(buyRes.list);
          boughtList.forEach((p) => {
            acquired.push(
              formatProxyOutput(
                { ...p, descr: initDescr },
                { usage: 1, maxReuse: cfg.maxReuse, source: 'purchased' }
              )
            );
          });
          purchasedCount = boughtList.length;
          if (buyRes.balance !== undefined) {
            latestBalance = `${buyRes.balance} ${buyRes.currency}`;
          }
        } else {
          warnings.push(`Purchase failed: ${buyRes.error || 'Unknown error'}`);
        }
      }

      if (acquired.length === 0) {
        return sendJson(res, 502, {
          status: 'error',
          error: 'No proxies could be acquired.',
          warnings,
        });
      }

      const wantText = parsedUrl.searchParams.get('format') === 'text';
      if (wantText) {
        return sendText(res, 200, acquired.map((p) => p.formatted).join('\n'));
      }

      return sendJson(res, 200, {
        status: 'ok',
        authMode: auth.authMode,
        requested: cfg.count,
        acquired: acquired.length,
        reused: reusedCount,
        purchased: purchasedCount,
        orderId,
        balance: latestBalance,
        formatted: acquired.map((p) => p.formatted),
        proxies: acquired,
        warnings,
      });
    }

    return sendJson(res, 404, { status: 'error', error: 'API endpoint not found.' });
  } catch (err) {
    const statusCode = Number(err.statusCode) || 500;
    const message = statusCode >= 500 && statusCode !== 502 && statusCode !== 503
      ? 'Internal server error.'
      : err.message;
    const extraHeaders = statusCode === 429
      ? { 'Retry-After': String(err.retryAfterSeconds || 5) }
      : {};
    console.error(`[API Error] ${req.method} ${pathname}: ${err.message}`);
    return sendJson(res, statusCode, { status: 'error', error: message }, extraHeaders);
  }
};

/**
 * Restricted CORS Proxy for the web frontend (/proxy?url=...)
 * Only allows HTTPS requests to px6.link / proxy6.net /api/* paths.
 */
const handleProxyRequest = async (req, res, parsedUrl) => {
  applyCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    applySecurityHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, OPTIONS' });
  }

  const targetUrlRaw = parsedUrl.searchParams.get('url');
  if (!targetUrlRaw) {
    return sendJson(res, 400, { error: 'Missing "url" query parameter.' });
  }

  let targetUrl;
  try {
    targetUrl = new URL(targetUrlRaw);
  } catch {
    return sendJson(res, 400, { error: 'Invalid "url" query parameter.' });
  }

  if (
    targetUrl.protocol !== 'https:' ||
    targetUrl.username ||
    targetUrl.password ||
    !ALLOWED_PROXY_HOSTS.has(targetUrl.hostname.toLowerCase()) ||
    !targetUrl.pathname.startsWith('/api/')
  ) {
    return sendJson(res, 403, { error: 'Target URL is not allowed.' });
  }

  try {
    const upstreamRes = await fetchUpstreamWithRetry(targetUrl);
    applySecurityHeaders(res);
    res.writeHead(upstreamRes.statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(upstreamRes.body);
  } catch (e) {
    const statusCode = Number(e.statusCode) || 502;
    const extraHeaders = statusCode === 429
      ? { 'Retry-After': String(e.retryAfterSeconds || 5) }
      : {};
    console.error(`[Proxy Error] ${e.message}`);
    sendJson(res, statusCode, { error: statusCode === 429 ? e.message : 'Proxy request failed.' }, extraHeaders);
  }
};

const serveStaticFile = (res, rawPathname) => {
  let decodedPath = '/';
  try {
    decodedPath = decodeURIComponent(rawPathname || '/');
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  let targetPath = path.resolve(DIST_DIR, relativePath);

  if (targetPath !== DIST_DIR && !targetPath.startsWith(DIST_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(targetPath, (err, stats) => {
    if (err || !stats.isFile()) {
      targetPath = path.resolve(DIST_DIR, 'index.html');
    }

    fs.readFile(targetPath, (readErr, data) => {
      if (readErr) {
        res.writeHead(500);
        res.end('Unable to load frontend build.');
        return;
      }

      const ext = path.extname(targetPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      applySecurityHeaders(res);
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(data);
    });
  });
};

const startServer = async () => {
  let vite = null;
  if (IS_DEV) {
    const { createServer: createViteServer } = await import('vite');
    const disableWsClientPlugin = {
      name: 'disable-vite-ws-client',
      transform(code, id) {
        if (id.includes('/vite/dist/client/client.mjs')) {
          return code
            .replace(
              'async connect({ onMessage, onDisconnection }) {',
              'async connect() { return;'
            )
            .replace(
              'ws.send(JSON.stringify(data));',
              'ws?.send(JSON.stringify(data));'
            );
        }
        return null;
      },
    };
    vite = await createViteServer({
      plugins: [disableWsClientPlugin],
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
  }

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (parsedUrl.pathname === '/api' || parsedUrl.pathname.startsWith('/api/')) {
      handleApiRequest(req, res, parsedUrl);
      return;
    }

    if (parsedUrl.pathname === '/proxy' || parsedUrl.pathname.startsWith('/proxy/')) {
      handleProxyRequest(req, res, parsedUrl);
      return;
    }

    if (vite) {
      vite.middlewares(req, res, () => {
        res.writeHead(404);
        res.end('Not Found');
      });
      return;
    }

    serveStaticFile(res, parsedUrl.pathname);
  });

  server.listen(PORT, HOST, () => {
    console.log(`Server running on http://${HOST}:${PORT} (${IS_DEV ? 'dev' : 'production'})`);
    if (!IS_DEV) {
      console.log(`Serving static files from: ${DIST_DIR}`);
    }
  });
};

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});