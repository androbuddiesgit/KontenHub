// HTTP utilities: zero-dependency gzip compression, RAM-cached pre-compressed static assets,
// JSON body parser, and mini pattern router (extracted from server.js for clarity & speed on 4X).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const GZIP_MIN_BYTES = 1024;

function acceptsGzip(headerVal) {
  return /\bgzip\b/i.test(String(headerVal || ''));
}

function sendJson(res, code, obj, extraHeaders) {
  if (res.writableEnded) return;
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const headers = Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extraHeaders);
  const wantGzip = acceptsGzip(res._acceptEncoding) && raw.length >= GZIP_MIN_BYTES && !headers['Content-Encoding'];
  if (wantGzip) {
    const gz = zlib.gzipSync(raw, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = headers['Vary'] ? (headers['Vary'] + ', Accept-Encoding') : 'Accept-Encoding';
    headers['Content-Length'] = gz.length;
    res.writeHead(code, headers);
    res.end(gz);
    return;
  }
  headers['Content-Length'] = raw.length;
  res.writeHead(code, headers);
  res.end(raw);
}

function readBody(req, maxBytes) {
  const limit = maxBytes || 1e6;
  return new Promise((resolve, reject) => {
    let b = '';
    let done = false;
    const fail = (status, message) => {
      if (done) return;
      done = true;
      reject(Object.assign(new Error(message), { status }));
    };
    req.on('data', (chunk) => {
      if (done) return;
      b += chunk;
      if (b.length > limit) {
        fail(413, 'payload terlalu besar');
        try { req.destroy(); } catch (e) {}
      }
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      if (!b.trim()) return resolve({});
      try {
        const parsed = JSON.parse(b);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('body harus berupa objek JSON'), { status: 400 }));
        }
        resolve(parsed);
      } catch (e) {
        reject(Object.assign(new Error('format JSON tidak valid'), { status: 400 }));
      }
    });
    req.on('error', (e) => fail(400, String((e && e.message) || e)));
  });
}

function createRouter() {
  const routes = [];
  function compilePattern(pattern) {
    const keys = [];
    const regexStr = '^' + pattern.replace(/:([a-zA-Z0-9_]+)/g, (_, k) => {
      keys.push(k);
      return '([^/]+)';
    }) + '$';
    return { re: new RegExp(regexStr), keys };
  }
  function route(method, pattern, handler, opts) {
    const { re, keys } = compilePattern(pattern);
    routes.push({ method, re, keys, handler, isPublic: !!(opts && opts.public) });
  }
  function matchRoute(method, pathname) {
    const mMethod = method === 'HEAD' ? 'GET' : method;
    for (const r of routes) {
      if (r.method !== mMethod) continue;
      const m = r.re.exec(pathname);
      if (!m) continue;
      const params = {};
      r.keys.forEach((k, i) => {
        try { params[k] = decodeURIComponent(m[i + 1]); } catch (e) { params[k] = m[i + 1]; }
      });
      return { route: r, params };
    }
    return null;
  }
  return { route, matchRoute, routes };
}

// RAM-cached + pre-gzipped static asset server (re-reads disk ONLY if file mtimeMs changes)
function createStaticAssetCache(publicDir) {
  const fileCache = new Map(); // filename -> { mtimeMs, raw, gz, hash, etag }
  let indexCache = null; // { sig, raw, gz, etag }

  function loadRawFile(filename) {
    const abs = path.join(publicDir, filename);
    const st = fs.statSync(abs);
    const prev = fileCache.get(filename);
    if (prev && prev.mtimeMs === st.mtimeMs) return prev;
    const raw = fs.readFileSync(abs);
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 10);
    const gz = zlib.gzipSync(raw, { level: 6 });
    const entry = {
      mtimeMs: st.mtimeMs,
      raw,
      gz,
      hash,
      etag: '"' + hash + '"',
    };
    fileCache.set(filename, entry);
    return entry;
  }

  function loadIndexHtml() {
    const htmlEntry = loadRawFile('index.html');
    const cssEntry = loadRawFile('style.css');
    const jsEntry = loadRawFile('app.js');
    const sig = htmlEntry.hash + ':' + cssEntry.hash + ':' + jsEntry.hash;
    if (indexCache && indexCache.sig === sig) return indexCache;
    const html = htmlEntry.raw.toString('utf8')
      .replace('/style.css', '/style.css?v=' + cssEntry.hash)
      .replace('/app.js', '/app.js?v=' + jsEntry.hash);
    const raw = Buffer.from(html, 'utf8');
    const gz = zlib.gzipSync(raw, { level: 6 });
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 10);
    indexCache = { sig, raw, gz, etag: '"' + hash + '"' };
    return indexCache;
  }

  function serveStatic(urlPath, meta, req, res, ctx) {
    try {
      const isRoot = urlPath === '/';
      const asset = isRoot ? loadIndexHtml() : loadRawFile(meta.file);
      let cache = 'no-store';
      if (!isRoot && ctx.url.searchParams.get('v')) {
        cache = 'public, max-age=31536000, immutable';
      }
      const inm = String(req.headers['if-none-match'] || '').trim();
      if (!isRoot && inm && inm === asset.etag) {
        res.writeHead(304, { 'ETag': asset.etag, 'Cache-Control': cache, 'Vary': 'Accept-Encoding' });
        return res.end();
      }
      const useGz = acceptsGzip(req.headers['accept-encoding']) && asset.raw.length >= GZIP_MIN_BYTES;
      const body = useGz ? asset.gz : asset.raw;
      const headers = {
        'Content-Type': meta.type,
        'Cache-Control': cache,
        'ETag': asset.etag,
        'Vary': 'Accept-Encoding',
        'Content-Length': body.length,
      };
      if (useGz) headers['Content-Encoding'] = 'gzip';
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (e) {
      sendJson(res, 500, { error: 'aset dashboard tidak ditemukan: ' + meta.file });
    }
  }

  return { loadRawFile, loadIndexHtml, serveStatic };
}

module.exports = {
  GZIP_MIN_BYTES,
  acceptsGzip,
  sendJson,
  readBody,
  createRouter,
  createStaticAssetCache,
};
