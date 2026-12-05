// Users, password hashing (scrypt + legacy SHA-256 auto-migration), persistent sessions with TTL, and login rate-limiting
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { CFG, USERS_PATH, SESSIONS_PATH, SESSION_TTL_MS, atomicWriteFile, updateEnvKey } = require('./config');

function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_PATH, 'utf8')); } catch (e) { return {}; }
}

const USERS = loadUsers();
const SESSIONS = new Map(); // token -> { user, created_at, expires_at }
const LAST_SEEN = {};       // user -> timestamp ms terakhir aktif
const LOGIN_ATTEMPTS = new Map(); // ip -> { count, resetAt }

const LOGIN_MAX_FAILS = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function loadPersistedSessions() {
  try {
    const raw = JSON.parse(fs.readFileSync(SESSIONS_PATH, 'utf8'));
    if (!raw || typeof raw !== 'object') return;
    const now = Date.now();
    for (const [token, s] of Object.entries(raw)) {
      if (typeof token === 'string' && /^[a-f0-9]{48}$/.test(token) && s && s.user && USERS[s.user] && s.expires_at > now) {
        SESSIONS.set(token, { user: s.user, created_at: s.created_at || now, expires_at: s.expires_at });
      }
    }
  } catch (e) { /* belum ada file sessions.json */ }
}

function savePersistedSessions() {
  try {
    const obj = {};
    const now = Date.now();
    for (const [token, s] of SESSIONS.entries()) {
      if (s.expires_at > now) obj[token] = s;
    }
    atomicWriteFile(SESSIONS_PATH, JSON.stringify(obj, null, 2), 0o600);
  } catch (e) {
    console.error('[auth] gagal simpan sessions.json:', String(e && e.message || e));
  }
}

loadPersistedSessions();

function hashPw(salt, pw) {
  return crypto.createHash('sha256').update(salt + ':' + pw).digest('hex');
}

function hashPwScrypt(salt, pw) {
  return 'scrypt$' + salt + '$' + crypto.scryptSync(pw, salt, 64).toString('hex');
}

function verifyPw(u, pw) {
  if (!u || typeof u.hash !== 'string') return false;
  if (u.hash.startsWith('scrypt$')) {
    const parts = u.hash.split('$');
    if (parts.length !== 3) return false;
    try {
      const key = crypto.scryptSync(pw, parts[1], 64);
      const stored = Buffer.from(parts[2], 'hex');
      return stored.length === key.length && crypto.timingSafeEqual(stored, key);
    } catch (e) { return false; }
  }
  if (!u.salt) return false;
  const legacy = Buffer.from(hashPw(u.salt, pw), 'hex');
  const stored = Buffer.from(u.hash, 'hex');
  return legacy.length === stored.length && crypto.timingSafeEqual(legacy, stored);
}

function saveUsers() {
  try {
    atomicWriteFile(USERS_PATH, JSON.stringify(USERS, null, 2), 0o600);
  } catch (e) {
    console.error('[auth] gagal simpan users.json:', String(e && e.message || e));
  }
}

function newSession(user) {
  const t = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  SESSIONS.set(t, { user, created_at: now, expires_at: now + SESSION_TTL_MS });
  LAST_SEEN[user] = now;
  savePersistedSessions();
  return t;
}

function sessionToken(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)kontenhub_session=([a-f0-9]{48})(?:;|$)/);
  return m ? m[1] : null;
}

function agentTokenEnvKey(user) {
  return 'AGENT_TOKEN_' + String(user || '').toUpperCase();
}

function timingSafeStrEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function bearerUser(req) {
  const auth = req.headers.authorization || '';
  const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  if (!m) return null;
  const provided = m[1];
  for (const uname of Object.keys(USERS)) {
    if (USERS[uname] && USERS[uname].disabled) continue;
    const stored = CFG[agentTokenEnvKey(uname)];
    if (stored && timingSafeStrEq(provided, stored)) {
      LAST_SEEN[uname] = Date.now();
      return uname;
    }
  }
  return null;
}

function createUserAccount(username, password) {
  const uname = String(username || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,23}$/.test(uname)) throw new Error('username harus 2-24 karakter (huruf kecil, angka, -, _)');
  if (['ai', 'system', 'admin', 'all'].includes(uname)) throw new Error('username "' + uname + '" dicadangkan sistem');
  if (USERS[uname]) throw new Error('username sudah ada: ' + uname);
  const pw = String(password || '');
  if (pw.length < 4) throw new Error('password minimal 4 karakter');
  USERS[uname] = { hash: hashPwScrypt(crypto.randomBytes(16).toString('hex'), pw) };
  saveUsers();
  return uname;
}

function setUserPassword(username, newPassword) {
  const uname = String(username || '').trim().toLowerCase();
  if (!USERS[uname]) throw new Error('user tidak ditemukan');
  const pw = String(newPassword || '');
  if (pw.length < 4) throw new Error('password minimal 4 karakter');
  USERS[uname].hash = hashPwScrypt(crypto.randomBytes(16).toString('hex'), pw);
  delete USERS[uname].salt;
  saveUsers();
}

function setUserDisabled(username, disabled) {
  const uname = String(username || '').trim().toLowerCase();
  if (!USERS[uname]) throw new Error('user tidak ditemukan');
  if (uname === 'yogi' && disabled) throw new Error('akun owner (yogi) tidak bisa dinonaktifkan');
  USERS[uname].disabled = !!disabled;
  saveUsers();
  if (disabled) {
    let changed = false;
    for (const [tok, s] of SESSIONS.entries()) {
      if (s.user === uname) { SESSIONS.delete(tok); changed = true; }
    }
    if (changed) savePersistedSessions();
  }
}

function generateAgentToken(user) {
  const uname = String(user || '').toLowerCase();
  if (!USERS[uname]) throw new Error('user tidak dikenal');
  const token = 'kh_' + uname + '_' + crypto.randomBytes(24).toString('hex');
  updateEnvKey(agentTokenEnvKey(uname), token);
  return token;
}

function revokeAgentToken(user) {
  const uname = String(user || '').toLowerCase();
  if (!USERS[uname]) throw new Error('user tidak dikenal');
  updateEnvKey(agentTokenEnvKey(uname), '');
}

function getAgentTokenMeta(user) {
  const val = CFG[agentTokenEnvKey(user)] || '';
  return {
    has_token: !!val,
    token_preview: val ? (val.slice(0, 12) + '…' + val.slice(-4)) : '',
  };
}

function sessionUser(req) {
  const t = sessionToken(req);
  if (t) {
    const s = SESSIONS.get(t);
    if (s) {
      const now = Date.now();
      if (now > s.expires_at) {
        SESSIONS.delete(t);
        savePersistedSessions();
      } else {
        LAST_SEEN[s.user] = now;
        return s.user;
      }
    }
  }
  return bearerUser(req);
}

function deleteSession(token) {
  if (token && SESSIONS.delete(token)) {
    savePersistedSessions();
  }
}

function clientIp(req) {
  const xff = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '';
  if (xff) return String(xff).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function checkLoginRateLimit(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const rec = LOGIN_ATTEMPTS.get(ip);
  if (rec && now < rec.resetAt && rec.count >= LOGIN_MAX_FAILS) {
    const waitSec = Math.ceil((rec.resetAt - now) / 1000);
    return { blocked: true, waitSec };
  }
  if (rec && now >= rec.resetAt) LOGIN_ATTEMPTS.delete(ip);
  return { blocked: false };
}

function recordLoginFail(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const rec = LOGIN_ATTEMPTS.get(ip);
  if (!rec || now >= rec.resetAt) {
    LOGIN_ATTEMPTS.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    rec.count++;
  }
}

function clearLoginFail(req) {
  LOGIN_ATTEMPTS.delete(clientIp(req));
}

function isSecureRequest(req) {
  return req.headers['x-forwarded-proto'] === 'https' || !!(req.socket && req.socket.encrypted);
}

function buildSessionCookie(token, req, maxAge) {
  const parts = [
    'kontenhub_session=' + token,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  if (maxAge != null) parts.push('Max-Age=' + maxAge);
  return parts.join('; ');
}

function authenticate(username, password) {
  const uname = String(username || '').trim().toLowerCase();
  const pw = String(password || '');
  const u = USERS[uname];
  if (!u || u.disabled || !verifyPw(u, pw)) return null;
  if (typeof u.hash === 'string' && !u.hash.startsWith('scrypt$')) {
    u.hash = hashPwScrypt(crypto.randomBytes(16).toString('hex'), pw);
    delete u.salt;
    saveUsers();
  }
  return uname;
}

function getOnlineUsers() {
  const now = Date.now();
  return Object.keys(USERS).filter(u => !(USERS[u] && USERS[u].disabled)).map(u => ({
    user: u,
    last_seen: LAST_SEEN[u] || null,
    online: !!(LAST_SEEN[u] && now - LAST_SEEN[u] < 5 * 60 * 1000),
  }));
}

setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [k, s] of SESSIONS.entries()) {
    if (now > s.expires_at) { SESSIONS.delete(k); changed = true; }
  }
  if (changed) savePersistedSessions();
  for (const [ip, r] of LOGIN_ATTEMPTS.entries()) {
    if (now >= r.resetAt) LOGIN_ATTEMPTS.delete(ip);
  }
}, 10 * 60 * 1000).unref();

module.exports = {
  USERS, SESSIONS, LAST_SEEN,
  hashPwScrypt, verifyPw, saveUsers,
  newSession, sessionToken, sessionUser, bearerUser, deleteSession,
  createUserAccount, setUserPassword, setUserDisabled,
  generateAgentToken, revokeAgentToken, getAgentTokenMeta,
  loadPersistedSessions, savePersistedSessions,
  checkLoginRateLimit, recordLoginFail, clearLoginFail,
  buildSessionCookie, authenticate, getOnlineUsers,
};
