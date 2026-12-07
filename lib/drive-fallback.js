// Google Drive Backup Fallback for Video Files (Zero npm dependencies)
// NAS remains the PRIMARY source. Only if the NAS file is missing or mount drops during upload,
// KontenHub looks up the Drive file ID in the backup manifest and streams it to a temporary file.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { CFG, HUB_DIR, fetchWithTimeout } = require('./config');
const { resolveVideo } = require('./store');

function getCandidateManifestPaths() {
  const list = [];
  if (CFG.DRIVE_MANIFEST_PATH) list.push(CFG.DRIVE_MANIFEST_PATH);
  if (process.env.DRIVE_MANIFEST_PATH) list.push(process.env.DRIVE_MANIFEST_PATH);
  list.push(path.join(HUB_DIR, 'drive-manifest.md'));
  list.push(path.join(os.homedir(), 'workspace', 'drive-backup', 'videos-manifest.md'));
  list.push('/root/workspace/drive-backup/videos-manifest.md');
  return [...new Set(list.filter(Boolean))];
}

function findManifestPath() {
  for (const p of getCandidateManifestPaths()) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch (e) {}
  }
  return null;
}

// Mendukung format:
// 1) JSON object/array: { "videos/a/b.mp4": "1AbCd..." } atau [{ path, file_id }]
// 2) Markdown table: | videos/a/b.mp4 | 1AbCdEfGhIjKlMnOpQrStUvWxYz |
// 3) Markdown bullet/key-val: - videos/a/b.mp4 -> 1AbCdEfGh... atau drive.google.com/file/d/<ID>
function parseDriveManifest(rawText) {
  const txt = String(rawText || '').trim();
  const byPath = new Map();
  const byBase = new Map();
  if (!txt) return { byPath, byBase, count: 0 };

  function addEntry(vPath, driveId) {
    const cleanPath = String(vPath || '').trim().replace(/^`+|`+$/g, '').replace(/\\/g, '/').replace(/^\/+/, '');
    const idMatch = /\/d\/([a-zA-Z0-9_-]{15,})|[?&]id=([a-zA-Z0-9_-]{15,})|^([a-zA-Z0-9_-]{15,})$/.exec(String(driveId || '').trim().replace(/^`+|`+$/g, ''));
    const cleanId = idMatch ? (idMatch[1] || idMatch[2] || idMatch[3]) : '';
    if (!cleanPath || !cleanId) return;
    const norm = cleanPath.toLowerCase();
    byPath.set(norm, cleanId);
    const base = path.posix.basename(norm);
    if (base && !byBase.has(base)) byBase.set(base, cleanId);
  }

  // Coba JSON dulu
  if (txt.startsWith('{') || txt.startsWith('[')) {
    try {
      const j = JSON.parse(txt);
      if (Array.isArray(j)) {
        for (const it of j) addEntry(it.path || it.file || it.name, it.drive_file_id || it.file_id || it.id || it.url);
      } else if (j && typeof j === 'object') {
        for (const [k, v] of Object.entries(j)) addEntry(k, typeof v === 'string' ? v : (v && (v.file_id || v.id)));
      }
      return { byPath, byBase, count: byPath.size };
    } catch (e) {}
  }

  for (const line of txt.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || /^\|[\s:-]+\|$/.test(trimmed)) continue;
    // Markdown table row: | col1 | col2 | ...
    if (trimmed.startsWith('|')) {
      const cols = trimmed.split('|').map(c => c.trim()).filter(Boolean);
      const vidCol = cols.find(c => /\.mp4\b/i.test(c));
      const idCol = cols.find(c => c !== vidCol && (/[a-zA-Z0-9_-]{20,}/.test(c) || /drive\.google\.com/i.test(c)));
      if (vidCol && idCol) addEntry(vidCol, idCol);
      continue;
    }
    // Bullet / key-value line
    const mVid = /((?:videos\/)?[^\s|`"'<>]+\.mp4)/i.exec(trimmed);
    if (mVid) {
      const rest = trimmed.slice(mVid.index + mVid[0].length);
      const mUrl = /drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{15,})|[?&]id=([a-zA-Z0-9_-]{15,})/i.exec(rest);
      const mId = mUrl || /(?:->|=>|:|\s)([a-zA-Z0-9_-]{20,})\b/.exec(rest);
      if (mId) addEntry(mVid[1], mId[1] || mId[2]);
    }
  }
  return { byPath, byBase, count: byPath.size };
}

function lookupDriveFileId(relVideoPath, manifestPathOverride) {
  const mPath = manifestPathOverride || findManifestPath();
  if (!mPath) return { found: false, reason: 'manifest Drive belum tersedia (DRIVE_MANIFEST_PATH / videos-manifest.md tidak ditemukan)', manifest_path: null };
  let parsed;
  try {
    parsed = parseDriveManifest(fs.readFileSync(mPath, 'utf8'));
  } catch (e) {
    return { found: false, reason: 'gagal membaca manifest Drive: ' + String(e.message || e), manifest_path: mPath };
  }
  const norm = String(relVideoPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const base = path.posix.basename(norm);
  const id = parsed.byPath.get(norm) || parsed.byPath.get(norm.replace(/^videos\//, '')) || parsed.byBase.get(base) || null;
  if (!id) {
    return { found: false, reason: 'file "' + relVideoPath + '" tidak ada dalam manifest Drive (' + parsed.count + ' entri)', manifest_path: mPath };
  }
  return { found: true, file_id: id, manifest_path: mPath };
}

function getDriveCredentialsInfo() {
  const accessToken = CFG.DRIVE_ACCESS_TOKEN || process.env.DRIVE_ACCESS_TOKEN || '';
  const refreshToken = CFG.DRIVE_REFRESH_TOKEN || process.env.DRIVE_REFRESH_TOKEN || '';
  const clientId = CFG.DRIVE_CLIENT_ID || CFG.YT_CLIENT_ID || process.env.DRIVE_CLIENT_ID || '';
  const clientSecret = CFG.DRIVE_CLIENT_SECRET || CFG.YT_CLIENT_SECRET || process.env.DRIVE_CLIENT_SECRET || '';
  const apiBase = (CFG.DRIVE_API_BASE || process.env.DRIVE_API_BASE || 'https://www.googleapis.com/drive/v3').replace(/\/$/, '');
  const tokenUrl = CFG.DRIVE_TOKEN_URL || process.env.DRIVE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
  const hasDirect = !!accessToken;
  const hasOauth = !!(refreshToken && clientId && clientSecret);
  return { accessToken, refreshToken, clientId, clientSecret, apiBase, tokenUrl, configured: hasDirect || hasOauth };
}

function getDriveFallbackStatus() {
  const mPath = findManifestPath();
  let entriesCount = 0;
  if (mPath) {
    try { entriesCount = parseDriveManifest(fs.readFileSync(mPath, 'utf8')).count; } catch (e) {}
  }
  const creds = getDriveCredentialsInfo();
  const missing = [];
  if (!mPath) missing.push('manifest videos-manifest.md (set DRIVE_MANIFEST_PATH atau taruh di /mnt/nas/konten-hub/drive-manifest.md)');
  if (!creds.configured) missing.push('kredensial Drive (DRIVE_REFRESH_TOKEN + YT_CLIENT_ID/SECRET atau DRIVE_ACCESS_TOKEN di .env)');
  return {
    ready: !!(mPath && creds.configured),
    manifest_found: !!mPath,
    manifest_path: mPath,
    entries_count: entriesCount,
    credentials_configured: creds.configured,
    missing,
  };
}

async function getDriveAccessToken() {
  const c = getDriveCredentialsInfo();
  if (c.accessToken) return c.accessToken;
  if (!c.refreshToken || !c.clientId || !c.clientSecret) {
    throw new Error('kredensial Google Drive belum diset (butuh DRIVE_REFRESH_TOKEN + YT_CLIENT_ID/YT_CLIENT_SECRET atau DRIVE_ACCESS_TOKEN di .env)');
  }
  const r = await fetchWithTimeout(c.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: c.clientId,
      client_secret: c.clientSecret,
      refresh_token: c.refreshToken,
      grant_type: 'refresh_token',
    }),
  }, 20000);
  const d = await r.json();
  if (!d.access_token) throw new Error('Drive OAuth refresh gagal: ' + JSON.stringify(d).slice(0, 200));
  return d.access_token;
}

async function downloadFromDriveToTemp(fileId, relVideoPath) {
  const token = await getDriveAccessToken();
  const c = getDriveCredentialsInfo();
  const url = c.apiBase + '/files/' + encodeURIComponent(fileId) + '?alt=media';
  const r = await fetchWithTimeout(url, {
    headers: { Authorization: 'Bearer ' + token },
  }, 180000);
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    throw new Error('Drive download HTTP ' + r.status + ': ' + txt.slice(0, 200));
  }
  const ext = path.extname(relVideoPath || '') || '.mp4';
  const tmpPath = path.join(os.tmpdir(), 'kontenhub-drive-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex') + ext);
  try {
    if (r.body && typeof Readable.fromWeb === 'function') {
      await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(tmpPath));
    } else {
      const buf = Buffer.from(await r.arrayBuffer());
      fs.writeFileSync(tmpPath, buf);
    }
    const st = fs.statSync(tmpPath);
    if (!st.size) throw new Error('file hasil download Drive kosong (0 byte)');
    return tmpPath;
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw e;
  }
}

// NAS primer dulu; jika NAS gagal/hilang, fallback ke Google Drive backup manifest
async function resolveVideoWithFallback(relVideoPath, opts) {
  opts = opts || {};
  let nasErr = null;
  try {
    const fileAbs = resolveVideo(relVideoPath);
    return {
      fileAbs,
      source: 'nas',
      drive_file_id: null,
      cleanup: () => {},
    };
  } catch (e) {
    nasErr = e;
  }

  const lookup = lookupDriveFileId(relVideoPath, opts.manifestPath);
  if (!lookup.found) {
    throw new Error('NAS gagal (' + String(nasErr && nasErr.message || nasErr) + ') dan fallback Drive tidak tersedia: ' + lookup.reason);
  }
  const tmpPath = await downloadFromDriveToTemp(lookup.file_id, relVideoPath);
  return {
    fileAbs: tmpPath,
    source: 'drive',
    drive_file_id: lookup.file_id,
    nas_error: String(nasErr && nasErr.message || nasErr),
    cleanup: () => { try { fs.unlinkSync(tmpPath); } catch (e) {} },
  };
}

module.exports = {
  getCandidateManifestPaths,
  findManifestPath,
  parseDriveManifest,
  lookupDriveFileId,
  getDriveFallbackStatus,
  getDriveAccessToken,
  downloadFromDriveToTemp,
  resolveVideoWithFallback,
};
