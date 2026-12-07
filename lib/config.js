// Configuration, paths, atomic file writes, timeout-safe fetch, and WIB date helpers
'use strict';

const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '8090', 10);
const HOST = process.env.HOST || '0.0.0.0';
const NAS_ROOT = process.env.NAS_ROOT || '/mnt/nas';
const VIDEOS_ROOT = path.join(NAS_ROOT, 'videos');
const HUB_DIR = path.join(NAS_ROOT, 'konten-hub');
const QUEUE_DIR = path.join(HUB_DIR, 'queue');
const MESSAGES_DIR = path.join(HUB_DIR, 'messages');
const TASKS_DIR = path.join(HUB_DIR, 'tasks');
const DISCUSSIONS_DIR = path.join(HUB_DIR, 'discussions');
const THUMBNAILS_DIR = path.join(HUB_DIR, 'thumbnails');
const LOGS_DIR = path.join(HUB_DIR, 'logs');
const ACTIVITY_LOG = path.join(LOGS_DIR, 'activity.jsonl');
const AI_LOG_FILE = path.join(LOGS_DIR, 'ai-usage.jsonl');
const KNOWLEDGE_FILE = path.join(HUB_DIR, 'office', 'shared-knowledge.json');
const VIDEO_META_FILE = path.join(HUB_DIR, 'office', 'video-meta.json');
const DESTINATIONS_FILE = path.join(HUB_DIR, 'office', 'destinations.json');
const AGENTS_FILE = path.join(HUB_DIR, 'office', 'agents.json');
const CONTENT_BANK_FILE = path.join(HUB_DIR, 'office', 'content-bank.json');
const ANALYTICS_CACHE = path.join(HUB_DIR, 'analytics-cache.json');

const CONFIG_PATH = process.env.CONFIG_PATH || path.join(__dirname, '..', '.env');
const USERS_PATH = process.env.USERS_PATH || path.join(__dirname, '..', 'users.json');
const SESSIONS_PATH = process.env.SESSIONS_PATH || path.join(path.dirname(USERS_PATH), 'sessions.json');

const AI_DAILY_QUOTA = parseInt(process.env.AI_DAILY_QUOTA || '50', 10);
const AI_CIRCUIT_FAILS = 3;
const AI_CIRCUIT_COOLDOWN_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = parseInt(process.env.SESSION_TTL_MS || String(7 * 24 * 60 * 60 * 1000), 10);

function loadEnv(p) {
  const out = {};
  try {
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) out[m[1]] = m[2].trim();
    }
  } catch (e) { /* config optional until tokens arrive */ }
  return out;
}

const CFG = loadEnv(CONFIG_PATH);
const FB_PAGE_ID = process.env.FB_PAGE_ID || CFG.FB_PAGE_ID || '';

function getOmniBase() {
  return (CFG.OMNIROUTE_BASE_URL || 'http://127.0.0.1:20128/v1').replace(/\/$/, '');
}

function getOmniKey() {
  return CFG.OMNIROUTE_API_KEY || '';
}

function atomicWriteFile(filePath, content, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  fs.writeFileSync(tmp, content);
  if (mode != null) {
    try { fs.chmodSync(tmp, mode); } catch (e) {}
  }
  fs.renameSync(tmp, filePath);
}

function updateEnvKey(key, value) {
  if (!/^[A-Z0-9_]+$/.test(key)) throw new Error('nama key env tidak valid');
  const cleanVal = String(value).replace(/[\r\n]/g, '');
  let envText = '';
  try { envText = fs.readFileSync(CONFIG_PATH, 'utf8'); } catch (e) {}
  const re = new RegExp('^' + key + '=.*$', 'm');
  if (re.test(envText)) {
    envText = envText.replace(re, () => key + '=' + cleanVal);
  } else {
    envText += (envText && !envText.endsWith('\n') ? '\n' : '') + key + '=' + cleanVal + '\n';
  }
  atomicWriteFile(CONFIG_PATH, envText, 0o600);
  CFG[key] = cleanVal;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const opts = Object.assign({}, options);
  const ms = timeoutMs || 30000;
  if (!opts.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    opts.signal = AbortSignal.timeout(ms);
  }
  return fetch(url, opts);
}

// Konversi timestamp ISO/Date ke tanggal lokal WIB (UTC+7) format YYYY-MM-DD
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
function toWibDateStr(input) {
  if (!input) return null;
  const d = input instanceof Date ? input : new Date(input);
  if (isNaN(d.getTime())) return null;
  return new Date(d.getTime() + WIB_OFFSET_MS).toISOString().slice(0, 10);
}

function toWibIso(input) {
  if (!input) return null;
  const d = input instanceof Date ? input : new Date(input);
  if (isNaN(d.getTime())) return null;
  const w = new Date(d.getTime() + WIB_OFFSET_MS);
  const pad = n => String(n).padStart(2, '0');
  return w.getUTCFullYear() + '-' + pad(w.getUTCMonth() + 1) + '-' + pad(w.getUTCDate()) +
    'T' + pad(w.getUTCHours()) + ':' + pad(w.getUTCMinutes()) + ':' + pad(w.getUTCSeconds()) + '+07:00';
}

function todayWibStr() {
  return toWibDateStr(new Date());
}

function wibHourNow(date) {
  const d = date instanceof Date ? date : new Date();
  return new Date(d.getTime() + WIB_OFFSET_MS).getUTCHours();
}

function wibTimeMinutesNow(date) {
  const d = date instanceof Date ? date : new Date();
  const w = new Date(d.getTime() + WIB_OFFSET_MS);
  return w.getUTCHours() * 60 + w.getUTCMinutes();
}

module.exports = {
  PORT, HOST, NAS_ROOT, VIDEOS_ROOT, HUB_DIR,
  QUEUE_DIR, MESSAGES_DIR, TASKS_DIR, DISCUSSIONS_DIR, THUMBNAILS_DIR, LOGS_DIR,
  ACTIVITY_LOG, AI_LOG_FILE, KNOWLEDGE_FILE, VIDEO_META_FILE, DESTINATIONS_FILE, AGENTS_FILE, CONTENT_BANK_FILE, ANALYTICS_CACHE,
  CONFIG_PATH, USERS_PATH, SESSIONS_PATH, FB_PAGE_ID,
  AI_DAILY_QUOTA, AI_CIRCUIT_FAILS, AI_CIRCUIT_COOLDOWN_MS, SESSION_TTL_MS,
  CFG, loadEnv, getOmniBase, getOmniKey,
  atomicWriteFile, updateEnvKey, fetchWithTimeout,
  toWibDateStr, toWibIso, todayWibStr, wibHourNow, wibTimeMinutesNow,
};
