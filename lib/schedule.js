// Slot picker, slot collision guard, and ±2-day similar title/theme detector (EN + ID)
'use strict';

const { toWibDateStr } = require('./config');
const { listJobs, getDestinationRule } = require('./store');

const SLOT_CONFLICT_WINDOW_MS = 30 * 60 * 1000; // ±30 menit dianggap bentrok di destinasi sama
const SIMILAR_THEME_WINDOW_MS = 2.5 * 24 * 60 * 60 * 1000; // ±2 hari (+margin beda jam)

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'into', 'onto', 'over', 'under',
  'through', 'across', 'when', 'what', 'where', 'how', 'why', 'not', 'but', 'you', 'are', 'was',
  'were', 'will', 'can', 'just', 'one', 'all', 'out', 'off', 'too', 'very', 'keep', 'never',
  'dan', 'yang', 'untuk', 'dari', 'dengan', 'pada', 'ini', 'itu', 'ada', 'tidak', 'akan', 'bisa',
  'jadi', 'dalam', 'saat', 'lagi', 'atau', 'juga', 'video', 'mp4', 'shorts', 'short', 'official',
]);

// Klaster tema semantik (EN + ID) agar judul berbeda kata tapi bertema sama (mis. "Ice" vs "Frozen") tetap tertangkap
const THEME_CLUSTERS = {
  ice_winter: ['ice', 'icy', 'frozen', 'freeze', 'frost', 'frosty', 'snow', 'snowy', 'winter', 'glacier', 'blizzard', 'cold', 'chill', 'slippery', 'es', 'beku', 'salju', 'dingin'],
  water_river: ['river', 'lake', 'stream', 'creek', 'bridge', 'ocean', 'sea', 'wave', 'waves', 'water', 'flood', 'tide', 'raft', 'boat', 'sungai', 'danau', 'jembatan', 'air', 'laut', 'ombak'],
  mountain_climb: ['mountain', 'peak', 'summit', 'hill', 'climb', 'climbing', 'cliff', 'ridge', 'slope', 'ledge', 'canyon', 'valley', 'gunung', 'puncak', 'daki', 'mendaki', 'tebing', 'lembah'],
  fire_heat: ['fire', 'flame', 'flames', 'burn', 'burning', 'ember', 'embers', 'spark', 'blaze', 'lava', 'volcano', 'inferno', 'ash', 'api', 'bara', 'bakar', 'panas'],
  storm_weather: ['storm', 'rain', 'rainy', 'thunder', 'lightning', 'wind', 'windy', 'gale', 'tempest', 'fog', 'mist', 'cloud', 'badai', 'hujan', 'petir', 'angin', 'kabut'],
  dark_light: ['dark', 'darkness', 'shadow', 'shadows', 'night', 'midnight', 'dawn', 'sunrise', 'sunset', 'light', 'lantern', 'torch', 'cave', 'tunnel', 'gelap', 'malam', 'bayangan', 'cahaya', 'fajar', 'gua'],
  forest_nature: ['forest', 'woods', 'jungle', 'tree', 'trees', 'leaf', 'vine', 'swamp', 'desert', 'sand', 'dune', 'hutan', 'pohon', 'gurun', 'pasir', 'rawa'],
  trap_obstacle: ['trap', 'spike', 'spikes', 'gap', 'chasm', 'pit', 'wall', 'gate', 'locked', 'maze', 'labyrinth', 'jebakan', 'duri', 'jurang', 'tembok', 'labirin'],
  persib_bobotoh: ['persib', 'bobotoh', 'maung', 'bandung', 'viking', 'gbla', 'stadion', 'juara', 'pangeran', 'biru', 'koplo'],
};

function wibSlotToIso(wibDateStr, hhmm) {
  const iso = new Date(wibDateStr + 'T' + hhmm + ':00+07:00').toISOString();
  return iso;
}

function addDaysWib(wibDateStr, days) {
  const base = new Date(wibDateStr + 'T00:00:00+07:00');
  return toWibDateStr(new Date(base.getTime() + days * 86400000));
}

function jobRefTimeMs(j) {
  const raw = j.scheduled_at || j.posted_at || j.created_at;
  if (!raw) return null;
  const ms = new Date(raw).getTime();
  return isNaN(ms) ? null : ms;
}

function getNextSlots(target, count, nowDate) {
  const rule = getDestinationRule(target);
  const slotsWib = (rule && rule.slots_wib && rule.slots_wib.length) ? rule.slots_wib : ['07:00'];
  const allowedDays = (rule && Array.isArray(rule.schedule_days_wib) && rule.schedule_days_wib.length)
    ? new Set(rule.schedule_days_wib.map(Number))
    : null;
  const maxCount = Math.min(Math.max(parseInt(count || '10', 10) || 10, 1), 30);
  const now = nowDate instanceof Date ? nowDate : new Date();
  const nowMs = now.getTime();
  const startWib = toWibDateStr(now);

  const activeJobs = listJobs().filter(j =>
    j.target === target && ['queued', 'pending_approval', 'posting', 'uploading', 'scheduled_on_platform', 'posted', 'posted_unverified'].includes(j.status)
  );

  const slots = [];
  let dayOffset = 0;
  while (slots.length < maxCount && dayOffset < 60) {
    const wibDate = addDaysWib(startWib, dayOffset);
    const dow = new Date(wibDate + 'T00:00:00Z').getUTCDay(); // 0=Min, 1=Sen, ..., 6=Sab
    if (allowedDays && !allowedDays.has(dow)) {
      dayOffset++;
      continue;
    }
    for (const hhmm of slotsWib) {
      if (slots.length >= maxCount) break;
      const iso = wibSlotToIso(wibDate, hhmm);
      const slotMs = new Date(iso).getTime();
      if (slotMs < nowMs - 60000) continue; // skip slot yang sudah lewat
      const occ = activeJobs.find(j => {
        const ms = jobRefTimeMs(j);
        return ms != null && Math.abs(ms - slotMs) <= SLOT_CONFLICT_WINDOW_MS;
      });
      slots.push({
        iso,
        wib_date: wibDate,
        wib_time: hhmm,
        label: wibDate + ' ' + hhmm + ' WIB',
        occupied: !!occ,
        job: occ ? { id: occ.id, title: occ.title || occ.file, status: occ.status } : null,
      });
    }
    dayOffset++;
  }

  const nextFree = slots.find(s => !s.occupied) || null;
  return {
    target,
    slots_wib: slotsWib,
    cadence_per_day: rule.cadence_per_day || slotsWib.length,
    next_free_slot: nextFree,
    slots,
  };
}

function findSlotConflict(target, scheduledIso, excludeJobId) {
  if (!scheduledIso) return null;
  const targetMs = new Date(scheduledIso).getTime();
  if (isNaN(targetMs)) return null;
  const active = listJobs().filter(j =>
    j.target === target &&
    j.id !== excludeJobId &&
    ['queued', 'pending_approval', 'posting', 'uploading', 'scheduled_on_platform', 'posted', 'posted_unverified'].includes(j.status)
  );
  for (const j of active) {
    const refIso = j.scheduled_at || j.posted_at;
    if (!refIso) continue;
    const ms = new Date(refIso).getTime();
    if (!isNaN(ms) && Math.abs(ms - targetMs) <= SLOT_CONFLICT_WINDOW_MS) {
      return j;
    }
  }
  return null;
}

function extractTokensAndThemes(title, file) {
  const baseFile = String(file || '').split('/').pop().replace(/\.mp4$/i, '').replace(/^\d{4}-\d{2}-\d{2}[-_]?/, '');
  const combined = (String(title || '') + ' ' + baseFile)
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ');
  const tokens = new Set();
  for (const w of combined.split(/\s+/)) {
    if (w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w)) {
      tokens.add(w);
    }
  }
  const themes = new Set();
  for (const [cluster, words] of Object.entries(THEME_CLUSTERS)) {
    for (const w of words) {
      if (tokens.has(w)) {
        themes.add(cluster);
        break;
      }
    }
  }
  return { tokens, themes };
}

function findSimilarThemes(target, title, file, scheduledIso, excludeJobId) {
  const refMs = scheduledIso ? new Date(scheduledIso).getTime() : Date.now();
  if (isNaN(refMs)) return [];
  const src = extractTokensAndThemes(title, file);
  if (!src.tokens.size && !src.themes.size) return [];

  const warnings = [];
  const candidates = listJobs().filter(j =>
    j.target === target &&
    j.id !== excludeJobId &&
    ['queued', 'pending_approval', 'posting', 'uploading', 'scheduled_on_platform', 'posted', 'draft'].includes(j.status)
  );

  for (const j of candidates) {
    const jMs = jobRefTimeMs(j);
    if (jMs == null || Math.abs(jMs - refMs) > SIMILAR_THEME_WINDOW_MS) continue;
    const cmp = extractTokensAndThemes(j.title, j.file);
    const matchedWords = [...src.tokens].filter(w => cmp.tokens.has(w));
    const matchedThemes = [...src.themes].filter(t => cmp.themes.has(t));
    // Abaikan klaster persib_bobotoh jika itu memang tema utama seluruh channel yt-askhila kecuali ada kata judul lain yang sama
    const meaningfulThemes = target === 'yt-askhila'
      ? matchedThemes.filter(t => t !== 'persib_bobotoh')
      : matchedThemes;

    if (meaningfulThemes.length > 0 || matchedWords.length >= 2) {
      const dateWib = toWibDateStr(new Date(jMs));
      const reasonParts = [];
      if (meaningfulThemes.length) reasonParts.push('tema ' + meaningfulThemes.join(', '));
      if (matchedWords.length) reasonParts.push('kata "' + matchedWords.slice(0, 4).join(', ') + '"');
      warnings.push({
        type: 'similar_theme',
        job_id: j.id,
        title: j.title || j.file,
        status: j.status,
        date: dateWib,
        matched_themes: meaningfulThemes,
        matched_words: matchedWords,
        message: 'Judul/tema mirip dengan "' + (j.title || j.file) + '" (' + dateWib + ', ' + j.status + ') — ' + reasonParts.join(' & '),
      });
    }
  }
  return warnings;
}

module.exports = {
  SLOT_CONFLICT_WINDOW_MS,
  SIMILAR_THEME_WINDOW_MS,
  wibSlotToIso,
  getNextSlots,
  findSlotConflict,
  extractTokensAndThemes,
  findSimilarThemes,
};
