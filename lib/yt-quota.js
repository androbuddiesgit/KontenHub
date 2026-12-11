// YouTube Data API v3 Quota Tracker (Zero npm dependencies)
// Daily default quota = 10,000 units/project, resets at midnight Pacific Time (America/Los_Angeles).
// Reserves a safety buffer so pre-upload never starves regular JIT uploads / sync / verification.
'use strict';

const fs = require('fs');
const path = require('path');
const { LOGS_DIR, CFG, atomicWriteFile } = require('./config');

const QUOTA_COSTS = {
  'videos.insert': 1600,
  'videos.update': 50,
  'videos.delete': 50,
  'thumbnails.set': 50,
  'videos.list': 1,
  'search.list': 100,
  'channels.list': 1,
  'commentThreads.list': 1,
  'comments.insert': 50,
};

function getQuotaFile() {
  return path.join(LOGS_DIR, 'yt-quota.json');
}

function getDailyLimit() {
  const n = parseInt(CFG.YT_DAILY_QUOTA || process.env.YT_DAILY_QUOTA || '10000', 10);
  return isNaN(n) || n < 1000 ? 10000 : n;
}

function getPreuploadReserve() {
  const n = parseInt(CFG.YT_PREUPLOAD_RESERVE || process.env.YT_PREUPLOAD_RESERVE || '1800', 10);
  return isNaN(n) || n < 0 ? 1800 : n;
}

// Tanggal hari ini di zona waktu Pacific (America/Los_Angeles) — mengikuti jadwal reset kuota resmi Google/YouTube API
function todayPacificDateStr(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  } catch (e) {
    // Fallback UTC-8 jika ICU timezone tidak tersedia
    return new Date(d.getTime() - 8 * 3600 * 1000).toISOString().slice(0, 10);
  }
}

let MEM_QUOTA = null;

function clearYtQuotaCache() {
  MEM_QUOTA = null;
}

function readQuotaState() {
  const ptDate = todayPacificDateStr();
  if (MEM_QUOTA && MEM_QUOTA.pt_date === ptDate) {
    return MEM_QUOTA;
  }
  const file = getQuotaFile();
  let state = null;
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && parsed.pt_date === ptDate) state = parsed;
    }
  } catch (e) {}
  if (!state) {
    state = { pt_date: ptDate, used: 0, by_op: {}, recent: [] };
  }
  MEM_QUOTA = state;
  return state;
}

function saveQuotaState(state) {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    atomicWriteFile(getQuotaFile(), JSON.stringify(state, null, 2));
  } catch (e) {}
}

function recordYtQuota(opName, customUnits, detail) {
  const units = typeof customUnits === 'number' && customUnits >= 0
    ? customUnits
    : (QUOTA_COSTS[opName] || 1);
  const state = readQuotaState();
  state.used = (state.used || 0) + units;
  state.by_op = state.by_op || {};
  state.by_op[opName] = (state.by_op[opName] || 0) + units;
  state.recent = Array.isArray(state.recent) ? state.recent : [];
  state.recent.push({
    at: new Date().toISOString(),
    op: opName,
    units,
    detail: detail ? String(detail).slice(0, 120) : '',
  });
  if (state.recent.length > 60) state.recent = state.recent.slice(-60);
  state.updated_at = new Date().toISOString();
  MEM_QUOTA = state;
  saveQuotaState(state);
  return getYtQuotaStatus();
}

function getYtQuotaStatus() {
  const state = readQuotaState();
  const limit = getDailyLimit();
  const reserve = getPreuploadReserve();
  const used = state.used || 0;
  const remaining = Math.max(0, limit - used);
  const preuploadBudgetLeft = Math.max(0, (limit - reserve) - used);
  return {
    pt_date: state.pt_date,
    used,
    limit,
    remaining,
    reserve_units: reserve,
    preupload_budget_left: preuploadBudgetLeft,
    percent_used: Math.min(100, Math.round((used / limit) * 1000) / 10),
    by_op: Object.assign({}, state.by_op || {}),
    recent: (state.recent || []).slice(-15).reverse(),
    reset_note: 'Kuota YouTube Data API v3 reset tiap 00:00 Pacific Time (~14:00/15:00 WIB).',
  };
}

function canPreuploadYouTube(hasThumbnail) {
  const cost = QUOTA_COSTS['videos.insert'] + (hasThumbnail ? QUOTA_COSTS['thumbnails.set'] : 0);
  const st = getYtQuotaStatus();
  const allowed = (st.used + cost) <= (st.limit - st.reserve_units);
  return {
    allowed,
    cost,
    used: st.used,
    limit: st.limit,
    reserve_units: st.reserve_units,
    preupload_budget_left: st.preupload_budget_left,
    reason: allowed
      ? ''
      : ('kuota YouTube hari ini (' + st.pt_date + ' PT) terpakai ' + st.used + '/' + st.limit +
         ' unit (cadangan aman ' + st.reserve_units + ' unit) — pre-upload ditunda agar upload lain tidak gagal kuota'),
  };
}

module.exports = {
  QUOTA_COSTS,
  todayPacificDateStr,
  clearYtQuotaCache,
  recordYtQuota,
  getYtQuotaStatus,
  canPreuploadYouTube,
};
