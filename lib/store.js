// NAS-backed JSON storage (queue, office messages, tasks, discussions, video meta, thumbnails, logs, knowledge)
// Strict ID validation prevents path traversal; all writes are atomic; all NAS reads are try/catch-safe.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  NAS_ROOT, VIDEOS_ROOT, QUEUE_DIR, MESSAGES_DIR, TASKS_DIR,
  DISCUSSIONS_DIR, THUMBNAILS_DIR, LOGS_DIR,
  ACTIVITY_LOG, AI_LOG_FILE, KNOWLEDGE_FILE, VIDEO_META_FILE,
  DESTINATIONS_FILE, AGENTS_FILE, CONTENT_BANK_FILE, FB_PAGE_ID, CFG,
  atomicWriteFile, updateEnvKey, toWibDateStr, toWibIso, todayWibStr,
} = require('./config');

const VALID_TARGETS = ['fb-moodbyte', 'yt-askhila', 'yt-moodbyte']; // legacy fallback list
const VALID_CHANNELS = ['umum', 'moodbyte', 'askhila']; // default channels
const VALID_VIDEO_STATUSES = ['raw', 'ready', 'revision', 'archive'];
const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function isValidId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

function safeJsonPath(dir, id) {
  if (!isValidId(id)) throw new Error('ID tidak valid');
  const full = path.resolve(dir, id + '.json');
  const base = path.resolve(dir) + path.sep;
  if (!full.startsWith(base)) throw new Error('path di luar direktori penyimpanan');
  return full;
}

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
}

// ---- In-Memory Read-Through Cache untuk folder NAS/SMB (zero dependency) ----
// Mengurangi SMB roundtrip pada polling 15 detik / 3 menit tanpa pernah menyajikan data basi setelah tulis/hapus.
const DIR_CACHE = new Map(); // dir -> { items, dirMtimeMs, fetchedAt }
const DIR_CACHE_TTL_MS = 15000;
const MEDIA_CACHE = new Map(); // key -> { items, sig, fetchedAt }
const MEDIA_CACHE_TTL_MS = 15000;
const CACHE_STATS = { dir_hits: 0, dir_misses: 0, media_hits: 0, media_misses: 0, ai_usage_hits: 0, ai_usage_misses: 0 };

function invalidateDirCache(dir) {
  if (dir) DIR_CACHE.delete(path.resolve(dir));
  else DIR_CACHE.clear();
}

function invalidateMediaCache(key) {
  if (key) MEDIA_CACHE.delete(key);
  else MEDIA_CACHE.clear();
}

function clearStoreCache() {
  DIR_CACHE.clear();
  MEDIA_CACHE.clear();
  AI_USAGE_CACHE.date = null;
  AI_USAGE_CACHE.stats = null;
  ACTIVITY_MEM.loaded = false;
  ACTIVITY_MEM.items = [];
}

function getStoreCacheStats() {
  return Object.assign({}, CACHE_STATS, {
    cached_dirs: DIR_CACHE.size,
    cached_media_keys: MEDIA_CACHE.size,
  });
}

function cloneItems(items) {
  return items.map(item => Object.assign({}, item));
}

function readJsonDir(dir, label) {
  ensureDir(dir);
  const absDir = path.resolve(dir);
  let dirMtimeMs = 0;
  try {
    dirMtimeMs = fs.statSync(absDir).mtimeMs;
  } catch (e) {
    console.error('[store] gagal stat direktori ' + label + ':', String(e && e.message || e));
    return [];
  }
  const now = Date.now();
  const cached = DIR_CACHE.get(absDir);
  if (cached && cached.dirMtimeMs === dirMtimeMs && (now - cached.fetchedAt) < DIR_CACHE_TTL_MS) {
    CACHE_STATS.dir_hits++;
    return cloneItems(cached.items);
  }
  CACHE_STATS.dir_misses++;
  let files;
  try {
    files = fs.readdirSync(absDir);
  } catch (e) {
    console.error('[store] gagal baca direktori ' + label + ':', String(e && e.message || e));
    return [];
  }
  const out = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(absDir, f), 'utf8')));
    } catch (e) {}
  }
  out.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  DIR_CACHE.set(absDir, { items: out, dirMtimeMs, fetchedAt: now });
  return cloneItems(out);
}

// Ringkasan ringan job untuk GET /api/queue agar HTML artikel Blogger tidak membebani payload daftar antrean
function summarizeJobForList(job) {
  if (!job || typeof job !== 'object') return job;
  const out = Object.assign({}, job);
  if (typeof out.content === 'string') {
    out.has_content = out.content.length > 0;
    out.content_bytes = Buffer.byteLength(out.content, 'utf8');
    out.content_preview = out.content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220);
    delete out.content;
  }
  return out;
}

// Arsip otomatis job 'posted' yang sudah lama ke queue/archive/YYYY-MM/ agar folder queue aktif tetap ramping di SMB
function archiveOldPostedJobs(maxAgeDays) {
  const days = Math.max(parseInt(maxAgeDays || '45', 10) || 45, 1);
  const cutoffMs = Date.now() - days * 86400000;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const jobs = listJobs();
  const archived = [];
  for (const j of jobs) {
    if (j.status !== 'posted') continue;
    const refIso = j.posted_at || j.updated_at || j.created_at;
    if (!refIso) continue;
    const refMs = new Date(refIso).getTime();
    if (isNaN(refMs) || refMs >= cutoffMs) continue;
    const ym = toWibDateStr(refIso).slice(0, 7) || 'unknown';
    const archDir = path.join(QUEUE_DIR, 'archive', ym);
    ensureDir(archDir);
    const dst = path.join(archDir, j.id + '.json');
    try {
      const raw = fs.readFileSync(jobPath(j.id), 'utf8');
      atomicWriteFile(dst, raw);
      fs.unlinkSync(jobPath(j.id));
      archived.push({ id: j.id, target: j.target, month: ym });
    } catch (e) {}
  }
  if (archived.length) invalidateDirCache(QUEUE_DIR);
  return { archived_count: archived.length, archived, max_age_days: days, cutoff_iso: cutoffIso };
}

function listArchivedJobs(limit) {
  const maxN = Math.min(Math.max(parseInt(limit || '100', 10) || 100, 1), 500);
  const archRoot = path.join(QUEUE_DIR, 'archive');
  if (!fs.existsSync(archRoot)) return [];
  const out = [];
  let months = [];
  try { months = fs.readdirSync(archRoot).sort().reverse(); } catch (e) { return []; }
  for (const m of months) {
    const mDir = path.join(archRoot, m);
    let files = [];
    try { files = fs.readdirSync(mDir).filter(f => f.endsWith('.json')); } catch (e) { continue; }
    for (const f of files) {
      try {
        const j = enrichJobWib(JSON.parse(fs.readFileSync(path.join(mDir, f), 'utf8')));
        j.archived = true;
        out.push(j);
      } catch (e) {}
    }
    if (out.length >= maxN) break;
  }
  out.sort((a, b) => (b.posted_at || b.created_at || '').localeCompare(a.posted_at || a.created_at || ''));
  return out.slice(0, maxN);
}

// ---- Queue store ----
function enrichJobWib(job) {
  if (!job || typeof job !== 'object') return job;
  const out = Object.assign({}, job);
  out.scheduled_at_wib = out.scheduled_at ? toWibIso(out.scheduled_at) : null;
  if (out.publish_at) out.publish_at_wib = toWibIso(out.publish_at);
  if (out.posted_at) out.posted_at_wib = toWibIso(out.posted_at);
  if (out.preuploaded_at) out.preuploaded_at_wib = toWibIso(out.preuploaded_at);
  if (out.created_at) out.created_at_wib = toWibIso(out.created_at);
  if (out.approved_at) out.approved_at_wib = toWibIso(out.approved_at);
  if (out.unapproved_at) out.unapproved_at_wib = toWibIso(out.unapproved_at);
  return out;
}

// Validasi keras YouTube: judul maks 100 karakter, thumbnail wajib untuk long-form (isShort === false)
function validateYouTubeJobInput(input, dest) {
  if (!dest || dest.platform !== 'youtube') return null;
  const src = input && typeof input === 'object' ? input : {};
  const title = String(src.title || '').trim();
  if (title.length > 100) {
    return 'Judul YouTube maksimal 100 karakter (saat ini ' + title.length + ' karakter) — persingkat judul terlebih dahulu';
  }
  const effectiveIsShort = typeof src.isShort === 'boolean' ? src.isShort : !!dest.is_short_default;
  const thumb = String(src.thumbnail || '').trim();
  if (!effectiveIsShort && !thumb) {
    return 'Thumbnail wajib diisi untuk video YouTube long-form (' + dest.id + ')';
  }
  return null;
}

// ---- Gerbang produksi YouTube (aturan user 14+16 Des 2026) ----
// Video vertikal 9:16 wajib Shorts maks 170 detik; thumbnail hook wajib sebelum approve.
// Metadata dibaca langsung dari box MP4 (mvhd/tkhd) di NAS — tanpa ffprobe, tanpa percaya
// klaim isShort/durasi dari payload agen. Fail-closed: metadata tak terbaca = job YT ditolak.
const YT_VERTICAL_MAX_SECONDS = 170;
const VIDEO_PROBE_CACHE = new Map(); // abs|size|mtimeMs -> {durationSeconds,width,height}

function probeMp4File(absPath) {
  const st = fs.statSync(absPath);
  const cacheKey = absPath + '|' + st.size + '|' + st.mtimeMs;
  const cached = VIDEO_PROBE_CACHE.get(cacheKey);
  if (cached) return Object.assign({}, cached);
  const fd = fs.openSync(absPath, 'r');
  try {
    const readAt = (len, pos) => {
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, pos);
      return n === len ? buf : buf.subarray(0, n);
    };
    // Iterasi box MP4 dalam rentang [start,end); cb(type, payloadStart, payloadEnd)
    const walkBoxes = (start, end, depth, cb) => {
      let pos = start;
      while (pos + 8 <= end) {
        const hdr = readAt(16, pos);
        if (hdr.length < 8) break;
        let size = hdr.readUInt32BE(0);
        const type = hdr.toString('ascii', 4, 8);
        let headerLen = 8;
        if (size === 1) {
          if (hdr.length < 16) break;
          size = Number(hdr.readBigUInt64BE(8));
          headerLen = 16;
        } else if (size === 0) {
          size = end - pos;
        }
        if (size < headerLen || pos + size > end + 8) break;
        cb(type, pos + headerLen, Math.min(pos + size, end), depth);
        pos += size;
      }
    };
    let durationSeconds = null;
    let best = null; // track video terbesar {width,height}
    const parseMvhd = (s, e) => {
      const buf = readAt(Math.min(e - s, 120), s);
      if (buf.length < 20) return;
      const version = buf[0];
      let timescale = 0;
      let duration = 0;
      if (version === 1) {
        if (buf.length < 32) return;
        timescale = buf.readUInt32BE(20);
        duration = Number(buf.readBigUInt64BE(24));
      } else {
        timescale = buf.readUInt32BE(12);
        duration = buf.readUInt32BE(16);
      }
      if (timescale > 0 && duration > 0) durationSeconds = duration / timescale;
    };
    const parseTkhd = (s, e) => {
      const len = e - s;
      if (len < 8) return;
      const buf = readAt(Math.min(len, 104), s);
      // width/height = 8 byte terakhir tkhd (fixed-point 16.16); matrix rotasi 36 byte sebelumnya
      const tail = readAt(8, e - 8);
      if (tail.length < 8) return;
      let width = tail.readUInt32BE(0) / 65536;
      let height = tail.readUInt32BE(4) / 65536;
      if (buf.length >= 44) {
        // matrix mulai setelah version/flags+times+trackID+reserved+duration+reserved+layer+altGroup+volume+reserved
        const version = buf[0];
        const matrixOff = version === 1 ? 52 : 40;
        if (buf.length >= matrixOff + 36) {
          const b = buf.readInt32BE(matrixOff + 4);
          const c = buf.readInt32BE(matrixOff + 12);
          if ((b !== 0 || c !== 0) && width > 0 && height > 0) {
            const tmp = width; width = height; height = tmp;
          }
        }
      }
      if (width > 0 && height > 0 && (!best || width * height > best.width * best.height)) {
        best = { width: Math.round(width), height: Math.round(height) };
      }
    };
    const parseMoov = (s, e) => {
      walkBoxes(s, e, 1, (type, ps, pe) => {
        if (type === 'mvhd') parseMvhd(ps, pe);
        else if (type === 'trak') {
          walkBoxes(ps, pe, 2, (t2, ps2, pe2) => {
            if (t2 === 'tkhd') parseTkhd(ps2, pe2);
          });
        }
      });
    };
    let foundMoov = false;
    walkBoxes(0, st.size, 0, (type, ps, pe) => {
      if (type === 'moov') { foundMoov = true; parseMoov(ps, pe); }
    });
    if (!foundMoov || !best || !(durationSeconds > 0)) {
      throw new Error('metadata MP4 tidak lengkap (moov=' + foundMoov +
        ', dimensi=' + (best ? best.width + 'x' + best.height : 'tidak terbaca') +
        ', durasi=' + (durationSeconds > 0 ? durationSeconds.toFixed(1) + ' detik' : 'tidak terbaca') + ')');
    }
    const out = { durationSeconds, width: best.width, height: best.height };
    if (VIDEO_PROBE_CACHE.size > 500) VIDEO_PROBE_CACHE.clear();
    VIDEO_PROBE_CACHE.set(cacheKey, out);
    return Object.assign({}, out);
  } finally {
    try { fs.closeSync(fd); } catch (e) {}
  }
}

function fmtSecondsId(sec) {
  return (Math.round(sec * 10) / 10).toFixed(1).replace('.', ',');
}

// Gerbang keras job YouTube. Return string error bila ditolak, null bila lolos.
// opts.requireThumbnail: true saat approve / job langsung queued (pending_approval boleh kosong dulu).
function checkYouTubeJobGate(input, dest, opts) {
  if (!dest || dest.platform !== 'youtube') return null;
  const src = input && typeof input === 'object' ? input : {};
  const file = String(src.file || '').trim();
  if (!file) {
    return 'Gerbang YouTube (' + dest.id + '): field file kosong — durasi video tidak terverifikasi, job ditolak';
  }
  let probe;
  try {
    probe = probeMp4File(resolveVideo(file));
  } catch (e) {
    return 'Gerbang YouTube (' + dest.id + '): durasi video tidak terverifikasi — metadata file "' + file +
      '" gagal dibaca dari NAS (' + String((e && e.message) || e) +
      '). Job ditolak; pastikan file MP4 final ada di NAS dan terbaca, lalu buat job ulang';
  }
  if (probe.height > probe.width && probe.durationSeconds > YT_VERTICAL_MAX_SECONDS) {
    return 'Gerbang YouTube (' + dest.id + '): video vertikal ' + probe.width + 'x' + probe.height +
      ' berdurasi ' + fmtSecondsId(probe.durationSeconds) + ' detik melebihi batas Shorts ' +
      YT_VERTICAL_MAX_SECONDS + ' detik — file "' + file +
      '" bukan Shorts dan tidak boleh dijadwalkan ke YouTube. Potong/rebuild video jadi maks ' +
      YT_VERTICAL_MAX_SECONDS + ' detik (target 150–170 detik) lalu buat job ulang';
  }
  if (probe.height > probe.width && src.isShort !== true) {
    return 'Gerbang YouTube (' + dest.id + '): video vertikal ' + probe.width + 'x' + probe.height +
      ' berdurasi ' + fmtSecondsId(probe.durationSeconds) + ' detik wajib diklasifikasikan Shorts ' +
      '(isShort=true), bukan long-form. Perbaiki field isShort pada job lalu coba lagi';
  }
  if (opts && opts.requireThumbnail && !String(src.thumbnail || '').trim()) {
    return 'Gerbang YouTube (' + dest.id + '): field thumbnail kosong — job YouTube tidak bisa di-approve/diantrekan ' +
      'tanpa thumbnail hook. Buat thumbnail (ChatGPT, Gemini bila limit, generator Muse, atau minta Jkowi), upload ke NAS, ' +
      'isi field thumbnail pada job, baru approve';
  }
  return null;
}
function jobPath(id) { return safeJsonPath(QUEUE_DIR, id); }
function listJobs() { return readJsonDir(QUEUE_DIR, 'queue').map(enrichJobWib); }
function getJob(id) {
  if (!isValidId(id)) return null;
  try { return enrichJobWib(JSON.parse(fs.readFileSync(jobPath(id), 'utf8'))); } catch (e) { return null; }
}
function saveJob(job) {
  if (!job || !isValidId(job.id)) throw new Error('job id tidak valid');
  const enriched = enrichJobWib(job);
  Object.assign(job, enriched);
  atomicWriteFile(jobPath(job.id), JSON.stringify(enriched, null, 2));
  invalidateDirCache(QUEUE_DIR);
}
function deleteJobFile(id) {
  fs.unlinkSync(jobPath(id));
  invalidateDirCache(QUEUE_DIR);
}
function sanitizeJobInput(input) {
  const src = input && typeof input === 'object' ? input : {};
  const target = String(src.target || '').trim();
  const isArticle = src.job_type === 'article' || isBloggerTarget(target);
  const clean = {
    target,
    job_type: isArticle ? 'article' : 'video',
  };
  if (src.file != null && src.file !== '') clean.file = String(src.file);
  if (src.title != null && src.title !== '') clean.title = String(src.title);
  if (src.caption != null && src.caption !== '') clean.caption = String(src.caption);
  if (src.content != null && String(src.content).trim() !== '') clean.content = String(src.content);
  if (Array.isArray(src.labels)) {
    clean.labels = src.labels.map(t => String(t).trim()).filter(Boolean);
  } else if (typeof src.labels === 'string' && src.labels.trim()) {
    clean.labels = src.labels.split(',').map(t => t.trim()).filter(Boolean);
  }
  if (Array.isArray(src.tags)) clean.tags = src.tags.map(t => String(t).trim()).filter(Boolean);
  if (src.categoryId != null && src.categoryId !== '') clean.categoryId = String(src.categoryId);
  if (['unlisted', 'public', 'private'].includes(src.privacyStatus)) clean.privacyStatus = src.privacyStatus;
  if (typeof src.isShort === 'boolean') clean.isShort = src.isShort;
  if (typeof src.is_draft === 'boolean') clean.is_draft = src.is_draft;
  if (typeof src.dry_run === 'boolean') clean.dry_run = src.dry_run;
  if (src.thumbnail != null && src.thumbnail !== '') clean.thumbnail = String(src.thumbnail);
  const rawSched = src.scheduled_at != null && src.scheduled_at !== '' ? src.scheduled_at : src.publish_date;
  if (rawSched != null && rawSched !== '') {
    const d = new Date(rawSched);
    if (isNaN(d.getTime())) throw new Error('format scheduled_at tidak valid');
    clean.scheduled_at = d.toISOString();
    if (isArticle) clean.publish_date = d.toISOString();
  }
  return clean;
}
function addJob(input, user, initialStatus) {
  ensureDir(QUEUE_DIR);
  const clean = sanitizeJobInput(input);
  const isBlogger = isBloggerTarget(clean.target);
  if (isBlogger || clean.job_type === 'article') {
    if (!isBlogger) throw new Error('job artikel hanya untuk destinasi Blogger');
    if (clean.file) throw new Error('destinasi Blogger hanya menerima artikel teks, bukan file video');
    if (!clean.title || !String(clean.title).trim()) throw new Error('judul artikel wajib diisi');
    if (!clean.content || !String(clean.content).trim()) throw new Error('konten artikel (content HTML) wajib diisi');
    clean.job_type = 'article';
    delete clean.file;
    delete clean.privacyStatus;
    delete clean.thumbnail;
    delete clean.isShort;
  } else {
    if (!clean.file) throw new Error('file video wajib diisi untuk destinasi video');
    clean.job_type = 'video';
    // Pastikan default privacy tidak pernah jatuh ke 'unlisted' secara tak sengaja
    if (!clean.privacyStatus) {
      const dest = getDestination(clean.target);
      clean.privacyStatus = (dest && ['public', 'unlisted', 'private'].includes(dest.privacy_default)) ? dest.privacy_default : 'public';
    }
  }
  const status = ['draft', 'pending_approval', 'queued'].includes(initialStatus) ? initialStatus : 'queued';
  const id = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
  // Field sistem ditaruh paling akhir agar tidak pernah bisa ditimpa oleh payload user
  const rec = enrichJobWib(Object.assign({}, clean, {
    id,
    status,
    created_at: new Date().toISOString(),
    created_by: user || 'jkowi',
  }));
  saveJob(rec);
  return rec;
}
function applyJobPatch(job, patch) {
  const src = patch && typeof patch === 'object' ? patch : {};
  const isArt = job.job_type === 'article' || isBloggerTarget(job.target);
  if (src.file != null && src.file !== '') {
    if (isArt) throw new Error('job artikel Blogger tidak menerima file video');
    resolveVideo(src.file);
    job.file = String(src.file);
  }
  if (src.target != null && src.target !== '') {
    if (!isValidDestination(src.target)) throw new Error('target tidak dikenal');
    if (isArt && !isBloggerTarget(src.target)) throw new Error('job artikel tidak bisa dipindahkan ke destinasi video');
    if (!isArt && isBloggerTarget(src.target)) throw new Error('job video tidak bisa dipindahkan ke destinasi Blogger');
    job.target = src.target;
  }
  if (src.title !== undefined) {
    if (src.title === '' || src.title === null) {
      if (isArt) throw new Error('judul artikel tidak boleh kosong');
      delete job.title;
    } else job.title = String(src.title);
  }
  if (src.caption !== undefined) {
    if (src.caption === '' || src.caption === null) delete job.caption;
    else job.caption = String(src.caption);
  }
  if (src.content !== undefined) {
    if (isArt && !String(src.content || '').trim()) throw new Error('konten artikel (content) tidak boleh kosong');
    if (!src.content) delete job.content;
    else job.content = String(src.content);
  }
  if (Array.isArray(src.labels)) job.labels = src.labels.map(t => String(t).trim()).filter(Boolean);
  else if (typeof src.labels === 'string') job.labels = src.labels.split(',').map(t => t.trim()).filter(Boolean);
  if (typeof src.is_draft === 'boolean') job.is_draft = src.is_draft;
  if (Array.isArray(src.tags)) job.tags = src.tags.map(t => String(t).trim()).filter(Boolean);
  if (src.categoryId !== undefined) {
    if (src.categoryId === '' || src.categoryId === null) delete job.categoryId;
    else job.categoryId = String(src.categoryId);
  }
  if (!isArt && ['unlisted', 'public', 'private'].includes(src.privacyStatus)) job.privacyStatus = src.privacyStatus;
  if (!isArt && typeof src.isShort === 'boolean') job.isShort = src.isShort;
  if (typeof src.dry_run === 'boolean') job.dry_run = src.dry_run;
  if (!isArt && src.thumbnail !== undefined) {
    if (!src.thumbnail) delete job.thumbnail;
    else {
      resolveThumbnail(src.thumbnail);
      job.thumbnail = String(src.thumbnail);
    }
  }
  if (src.scheduled_at !== undefined) {
    if (!src.scheduled_at) { delete job.scheduled_at; delete job.publish_date; }
    else {
      const d = new Date(src.scheduled_at);
      if (isNaN(d.getTime())) throw new Error('format scheduled_at tidak valid');
      job.scheduled_at = d.toISOString();
      if (isArt) job.publish_date = d.toISOString();
    }
  }
  job.updated_at = new Date().toISOString();
  saveJob(job);
  return job;
}

// ---- Office messages ----
function msgPath(id) { return safeJsonPath(MESSAGES_DIR, id); }
function listMessages() { return readJsonDir(MESSAGES_DIR, 'messages'); }
function getMessage(id) {
  if (!isValidId(id)) return null;
  try { return JSON.parse(fs.readFileSync(msgPath(id), 'utf8')); } catch (e) { return null; }
}
function saveMessage(m) {
  if (!m || !isValidId(m.id)) throw new Error('message id tidak valid');
  atomicWriteFile(msgPath(m.id), JSON.stringify(m, null, 2));
  invalidateDirCache(MESSAGES_DIR);
}
function deleteMessageFile(id) {
  fs.unlinkSync(msgPath(id));
  invalidateDirCache(MESSAGES_DIR);
}
function addMessage(m, from) {
  ensureDir(MESSAGES_DIR);
  const id = 'm' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const rec = Object.assign({}, m, {
    id,
    status: 'sent',
    from,
    created_at: new Date().toISOString(),
  });
  saveMessage(rec);
  return rec;
}

// ---- Office Discussions (Channel + Reply Thread + @mention + Ref Attachment) ----
function discussionPath(id) { return safeJsonPath(DISCUSSIONS_DIR, id); }
function listDiscussions(channel) {
  let all = readJsonDir(DISCUSSIONS_DIR, 'discussions');
  if (channel) all = all.filter(d => d.channel === channel);
  // Urutkan kronologis (lama -> baru) agar natural untuk chat/thread
  all.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
  return all;
}
function getDiscussion(id) {
  if (!isValidId(id)) return null;
  try { return JSON.parse(fs.readFileSync(discussionPath(id), 'utf8')); } catch (e) { return null; }
}
function saveDiscussion(d) {
  if (!d || !isValidId(d.id)) throw new Error('discussion id tidak valid');
  atomicWriteFile(discussionPath(d.id), JSON.stringify(d, null, 2));
  invalidateDirCache(DISCUSSIONS_DIR);
}
function deleteDiscussionFile(id) {
  fs.unlinkSync(discussionPath(id));
  invalidateDirCache(DISCUSSIONS_DIR);
}
function extractMentions(text, extraUsers) {
  const known = new Set(['yogi', 'jkowi', 'vigay', 'ai']);
  for (const u of (extraUsers || [])) known.add(String(u).toLowerCase());
  try {
    const ag = readAgentsRaw();
    for (const k of Object.keys(ag)) known.add(k.toLowerCase());
  } catch (e) {}
  const found = new Set();
  for (const m of String(text || '').matchAll(/@([a-z0-9_-]{2,24})\b/gi)) {
    const name = m[1].toLowerCase();
    if (known.has(name)) found.add(name);
  }
  return [...found];
}
function sanitizeRef(ref) {
  if (!ref || typeof ref !== 'object') return null;
  if (!['video', 'job', 'task'].includes(ref.type)) return null;
  const id = String(ref.id || '').trim();
  if (!id) return null;
  return {
    type: ref.type,
    id: id.slice(0, 300),
    label: String(ref.label || id).slice(0, 160),
  };
}
function addDiscussion(input, author, extraUsers) {
  ensureDir(DISCUSSIONS_DIR);
  const channels = getDiscussionChannels();
  const channel = channels.includes(input.channel) ? input.channel : 'umum';
  const parentId = input.parent_id ? String(input.parent_id) : null;
  if (parentId) {
    const parent = getDiscussion(parentId);
    if (!parent) throw new Error('thread induk tidak ditemukan');
  }
  const text = String(input.text || '').trim();
  if (!text) throw new Error('isi diskusi wajib');
  const id = 'd' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const now = new Date().toISOString();
  const rec = {
    id,
    channel,
    parent_id: parentId,
    author,
    text: text.slice(0, 4000),
    mentions: extractMentions(text, extraUsers),
    ref: sanitizeRef(input.ref),
    read_by: { [author]: now },
    created_at: now,
  };
  saveDiscussion(rec);
  return rec;
}
function markChannelRead(channel, user) {
  const channels = getDiscussionChannels();
  if (!channels.includes(channel) || !user) return 0;
  const now = new Date().toISOString();
  let updated = 0;
  for (const post of listDiscussions(channel)) {
    if (!post.read_by || !post.read_by[user]) {
      post.read_by = post.read_by || {};
      post.read_by[user] = now;
      saveDiscussion(post);
      updated++;
    }
  }
  return updated;
}
function countUnreadDiscussions(user) {
  const channels = getDiscussionChannels();
  const byChannel = {};
  for (const ch of channels) byChannel[ch] = 0;
  let total = 0;
  let mentions = 0;
  for (const post of listDiscussions()) {
    if (post.author === user) continue;
    if (!post.read_by || !post.read_by[user]) {
      if (byChannel[post.channel] != null) byChannel[post.channel]++;
      total++;
      if (Array.isArray(post.mentions) && post.mentions.includes(user)) mentions++;
    }
  }
  return { total, mentions, by_channel: byChannel };
}

// ---- Office tasks ----
function taskPath(id) { return safeJsonPath(TASKS_DIR, id); }
function listTasks() { return readJsonDir(TASKS_DIR, 'tasks'); }
function getTask(id) {
  if (!isValidId(id)) return null;
  try { return JSON.parse(fs.readFileSync(taskPath(id), 'utf8')); } catch (e) { return null; }
}
function saveTask(t) {
  if (!t || !isValidId(t.id)) throw new Error('task id tidak valid');
  t.updated_at = new Date().toISOString();
  atomicWriteFile(taskPath(t.id), JSON.stringify(t, null, 2));
  invalidateDirCache(TASKS_DIR);
}
function taskEvent(t, by, action, note) {
  t.history = t.history || [];
  t.history.push({ at: new Date().toISOString(), by, action, note: note || '' });
}
function addTask(t, user) {
  ensureDir(TASKS_DIR);
  const id = 't' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const rec = Object.assign({}, t, {
    id,
    status: 'open',
    priority: ['low', 'normal', 'high'].includes(t.priority) ? t.priority : 'normal',
    created_at: new Date().toISOString(),
    created_by: user,
    claimed_by: null,
    result: null,
    history: [],
  });
  taskEvent(rec, user, 'created', rec.title || '');
  saveTask(rec);
  return rec;
}

// ---- NAS videos & video metadata (read-only videos, metadata JSON in konten-hub/office/) ----
function dirTreeMtimeSig(roots) {
  const parts = [];
  const walkDirs = (dir) => {
    let st;
    try { st = fs.statSync(dir); } catch (e) { return; }
    parts.push(dir + ':' + st.mtimeMs);
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      if (e.isDirectory()) walkDirs(path.join(dir, e.name));
    }
  };
  for (const r of roots) walkDirs(r);
  return parts.join('|');
}

function listNasVideos(forceRefresh) {
  const now = Date.now();
  const cached = MEDIA_CACHE.get('videos');
  const sig = dirTreeMtimeSig([VIDEOS_ROOT]);
  if (!forceRefresh && cached && cached.sig === sig && (now - cached.fetchedAt) < MEDIA_CACHE_TTL_MS) {
    CACHE_STATS.media_hits++;
    return cloneItems(cached.items);
  }
  CACHE_STATS.media_misses++;
  const out = [];
  const walk = (dir, rel) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(p, r);
      else if (/\.mp4$/i.test(e.name)) {
        try { out.push({ path: 'videos/' + r, size: fs.statSync(p).size }); } catch (err) {}
      }
    }
  };
  walk(VIDEOS_ROOT, '');
  out.sort((a, b) => a.path.localeCompare(b.path));
  MEDIA_CACHE.set('videos', { items: out, sig, fetchedAt: now });
  return cloneItems(out);
}

function resolveVideo(relPath) {
  const raw = String(relPath || '');
  if (!raw || raw.includes('\0') || raw.includes('\\')) throw new Error('path video tidak valid');
  const cleaned = raw.replace(/^videos\//, '');
  const rootAbs = path.resolve(VIDEOS_ROOT);
  const abs = path.resolve(rootAbs, cleaned);
  if (!abs.startsWith(rootAbs + path.sep)) throw new Error('path di luar folder videos');
  if (!fs.existsSync(abs)) throw new Error('file tidak ditemukan: ' + relPath);
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error('path bukan file video: ' + relPath);
  return abs;
}

function readVideoMeta() {
  try { return JSON.parse(fs.readFileSync(VIDEO_META_FILE, 'utf8')); } catch (e) { return {}; }
}

function setVideoMeta(videoPath, data, user) {
  resolveVideo(videoPath);
  const all = readVideoMeta();
  const status = VALID_VIDEO_STATUSES.includes(data.status) ? data.status : 'raw';
  const note = String(data.note || '').trim().slice(0, 500);
  all[videoPath] = {
    status,
    note,
    updated_by: user,
    updated_at: new Date().toISOString(),
  };
  atomicWriteFile(VIDEO_META_FILE, JSON.stringify(all, null, 2));
  return all[videoPath];
}

// ---- Thumbnails (upload & list for YouTube custom thumbnail) ----
function detectImageType(buf) {
  if (!buf || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return { ext: '.jpg', mime: 'image/jpeg' };
  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return { ext: '.png', mime: 'image/png' };
  // WebP: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { ext: '.webp', mime: 'image/webp' };
  return null;
}

function listThumbnails(forceRefresh) {
  ensureDir(THUMBNAILS_DIR);
  const now = Date.now();
  const cached = MEDIA_CACHE.get('thumbnails');
  const sig = dirTreeMtimeSig([THUMBNAILS_DIR, VIDEOS_ROOT]);
  if (!forceRefresh && cached && cached.sig === sig && (now - cached.fetchedAt) < MEDIA_CACHE_TTL_MS) {
    CACHE_STATS.media_hits++;
    return cloneItems(cached.items);
  }
  CACHE_STATS.media_misses++;
  const out = [];
  // 1. Thumbnail yang diupload ke konten-hub/thumbnails/
  try {
    for (const f of fs.readdirSync(THUMBNAILS_DIR)) {
      if (!/\.(jpg|jpeg|png|webp)$/i.test(f)) continue;
      try {
        const st = fs.statSync(path.join(THUMBNAILS_DIR, f));
        if (st.isFile()) out.push({ path: 'thumbnails/' + f, name: f, size: st.size, mtime: st.mtime.toISOString(), source: 'upload' });
      } catch (e) {}
    }
  } catch (e) {}
  // 2. Gambar thumbnail yang sudah ada di NAS di bawah folder videos/
  const walkImgs = (dir, rel) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walkImgs(p, r);
      else if (/\.(jpg|jpeg|png|webp)$/i.test(e.name)) {
        try {
          const st = fs.statSync(p);
          if (st.isFile()) out.push({ path: 'videos/' + r, name: 'videos/' + r, size: st.size, mtime: st.mtime.toISOString(), source: 'nas' });
        } catch (err) {}
      }
    }
  };
  walkImgs(VIDEOS_ROOT, '');
  out.sort((a, b) => b.mtime.localeCompare(a.mtime));
  MEDIA_CACHE.set('thumbnails', { items: out, sig, fetchedAt: now });
  return cloneItems(out);
}

function resolveThumbnail(relPath) {
  const raw = String(relPath || '').trim();
  if (!raw || raw.includes('\0') || raw.includes('\\') || raw.includes('..')) throw new Error('path thumbnail tidak valid');
  let rootAbs, cleaned;
  if (raw.startsWith('thumbnails/')) {
    rootAbs = path.resolve(THUMBNAILS_DIR);
    cleaned = raw.slice('thumbnails/'.length);
  } else if (raw.startsWith('videos/')) {
    rootAbs = path.resolve(VIDEOS_ROOT);
    cleaned = raw.slice('videos/'.length);
  } else if (raw.startsWith('/mnt/nas/')) {
    // Terima juga path absolut NAS bila dikirim agen (tetap harus di bawah NAS_ROOT)
    rootAbs = path.resolve(NAS_ROOT);
    cleaned = raw.slice('/mnt/nas/'.length);
  } else {
    rootAbs = path.resolve(NAS_ROOT);
    cleaned = raw.replace(/^\/+/, '');
  }
  const abs = path.resolve(rootAbs, cleaned);
  if (!abs.startsWith(rootAbs + path.sep)) throw new Error('path thumbnail di luar folder NAS');
  const ext = path.extname(abs).toLowerCase();
  if (!['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) throw new Error('format thumbnail harus JPG, PNG, atau WebP');
  if (!fs.existsSync(abs)) throw new Error('file thumbnail tidak ditemukan: ' + relPath);
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error('thumbnail bukan file');
  if (st.size <= 0) throw new Error('file thumbnail kosong');
  if (st.size > 2 * 1024 * 1024) throw new Error('ukuran thumbnail maksimal 2 MB (batas YouTube)');
  const mime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
  return { abs, mime, size: st.size };
}

function saveUploadedThumbnail(filename, base64Data) {
  ensureDir(THUMBNAILS_DIR);
  const cleanB64 = String(base64Data || '').replace(/^data:image\/[a-z+]+;base64,/i, '');
  const buf = Buffer.from(cleanB64, 'base64');
  if (!buf.length) throw new Error('data gambar kosong');
  if (buf.length > 2 * 1024 * 1024) throw new Error('ukuran thumbnail maksimal 2 MB');
  const info = detectImageType(buf);
  if (!info) throw new Error('format gambar harus JPG, PNG, atau WebP');
  const baseName = String(filename || 'thumb').replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40) || 'thumb';
  const finalName = Date.now().toString(36) + '-' + baseName + info.ext;
  const full = path.join(THUMBNAILS_DIR, finalName);
  atomicWriteFile(full, buf);
  invalidateMediaCache('thumbnails');
  return { path: 'thumbnails/' + finalName, name: finalName, size: buf.length, mime: info.mime };
}

// ---- Activity & AI usage logs (dengan rotasi otomatis + cache RAM agar 4X tidak parse file besar berulang) ----
const LOG_ROTATE_KEEP_LINES = 1000;
const LOG_APPEND_COUNTERS = { activity: 0, ai: 0 };
const ACTIVITY_MEM = { loaded: false, items: [] };
const AI_USAGE_CACHE = { date: null, stats: null };

function getMaxLogBytes() {
  const v = parseInt(CFG.MAX_LOG_BYTES || process.env.MAX_LOG_BYTES || String(1024 * 1024), 10);
  return (isNaN(v) || v < 4096) ? (1024 * 1024) : v;
}

function rotateLogIfNeeded(filePath, prefix, forceCheck) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const maxBytes = getMaxLogBytes();
    if (!forceCheck) {
      const k = prefix === 'ai' ? 'ai' : 'activity';
      LOG_APPEND_COUNTERS[k] = (LOG_APPEND_COUNTERS[k] || 0) + 1;
      if (maxBytes >= 262144 && (LOG_APPEND_COUNTERS[k] % 40) !== 0) return false;
    }
    const st = fs.statSync(filePath);
    if (st.size <= maxBytes) return false;
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
    if (lines.length <= 20) return false;
    const keepCount = Math.min(LOG_ROTATE_KEEP_LINES, Math.max(10, Math.floor(lines.length / 2)));
    const older = lines.slice(0, lines.length - keepCount);
    const recent = lines.slice(-keepCount);
    const archDir = path.join(LOGS_DIR, 'archive');
    ensureDir(archDir);
    const stamp = todayWibStr().replace(/-/g, '') + '-' + Date.now().toString(36);
    const archFile = path.join(archDir, prefix + '-' + stamp + '.jsonl');
    atomicWriteFile(archFile, older.join('\n') + '\n');
    atomicWriteFile(filePath, recent.join('\n') + '\n');
    return true;
  } catch (e) {
    return false;
  }
}

function logActivity(by, type, detail) {
  try {
    ensureDir(LOGS_DIR);
    const rec = {
      at: new Date().toISOString(),
      by,
      type,
      detail: detail || '',
    };
    fs.appendFileSync(ACTIVITY_LOG, JSON.stringify(rec) + '\n');
    if (ACTIVITY_MEM.loaded) {
      ACTIVITY_MEM.items.push(rec);
      if (ACTIVITY_MEM.items.length > 500) ACTIVITY_MEM.items = ACTIVITY_MEM.items.slice(-500);
    }
    rotateLogIfNeeded(ACTIVITY_LOG, 'activity', false);
  } catch (e) {}
}

function readActivity(n) {
  const limit = Math.min(Math.max(parseInt(n || '50', 10) || 50, 1), 500);
  try {
    if (!ACTIVITY_MEM.loaded) {
      if (!fs.existsSync(ACTIVITY_LOG)) {
        ACTIVITY_MEM.loaded = true;
        ACTIVITY_MEM.items = [];
      } else {
        const lines = fs.readFileSync(ACTIVITY_LOG, 'utf8').split('\n').filter(Boolean);
        ACTIVITY_MEM.items = lines.slice(-500)
          .map(l => { try { return JSON.parse(l); } catch (e) { return null; } })
          .filter(Boolean);
        ACTIVITY_MEM.loaded = true;
      }
    }
    return ACTIVITY_MEM.items.slice(-limit).reverse();
  } catch (e) { return []; }
}

function aiLog(entry) {
  try {
    ensureDir(LOGS_DIR);
    fs.appendFileSync(AI_LOG_FILE, JSON.stringify(entry) + '\n');
    const today = todayWibStr();
    if (AI_USAGE_CACHE.stats && AI_USAGE_CACHE.date === today) {
      const a = entry.agent;
      if (a) {
        const s = AI_USAGE_CACHE.stats[a] || (AI_USAGE_CACHE.stats[a] = { today: 0, total: 0, errors: 0, last_error: null });
        s.total++;
        if (toWibDateStr(entry.at) === today) s.today++;
        if (entry.status === 'error') { s.errors++; s.last_error = entry.error || null; }
      }
    }
    if (rotateLogIfNeeded(AI_LOG_FILE, 'ai', false)) {
      AI_USAGE_CACHE.stats = null;
    }
  } catch (e) {}
}

function aiUsageStats() {
  const today = todayWibStr();
  if (AI_USAGE_CACHE.stats && AI_USAGE_CACHE.date === today) {
    CACHE_STATS.ai_usage_hits++;
    const clone = {};
    for (const [k, v] of Object.entries(AI_USAGE_CACHE.stats)) clone[k] = Object.assign({}, v);
    return clone;
  }
  CACHE_STATS.ai_usage_misses++;
  const out = {};
  try {
    if (fs.existsSync(AI_LOG_FILE)) {
      for (const line of fs.readFileSync(AI_LOG_FILE, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          const s = out[e.agent] || (out[e.agent] = { today: 0, total: 0, errors: 0, last_error: null });
          s.total++;
          if (toWibDateStr(e.at) === today) s.today++;
          if (e.status === 'error') { s.errors++; s.last_error = e.error || null; }
        } catch (e) {}
      }
    }
  } catch (e) {}
  AI_USAGE_CACHE.date = today;
  AI_USAGE_CACHE.stats = out;
  const clone = {};
  for (const [k, v] of Object.entries(out)) clone[k] = Object.assign({}, v);
  return clone;
}

function aiUsageToday(agent) {
  const stats = aiUsageStats();
  return (stats[agent] && stats[agent].today) || 0;
}

// ---- Shared Knowledge, Destination Rules & Caption Templates ----
const DEFAULT_DESTINATION_RULES = {
  'yt-moodbyte': {
    name: 'YouTube — MoodByte',
    platform: 'youtube',
    language: 'en',
    audience: 'International (English-speaking)',
    format: 'Shorts (9:16, ~30s)',
    is_short_default: true,
    privacy_default: 'public',
    title_rules: 'Short punchy English hook, max 70 chars, zero Indonesian words, no clickbait.',
    caption_template: '{hook}\n\n{cta}\n\n{hashtags}',
    cta: 'Subscribe for daily 30s retro motivation!',
    hashtags: '#Shorts #MoodByte #Motivation #PixelArt #Mindset',
    cadence_per_day: 2,
    slots_wib: ['00:00', '07:00'],
    notes: 'Retro platformer visual storytelling + SFX, tanpa dialog. Audiens luar negeri.',
  },
  'fb-moodbyte': {
    name: 'Facebook — MoodByte Page',
    platform: 'facebook',
    language: 'en',
    audience: 'International (English-speaking)',
    format: 'Short Video / Reels (~30s, tanpa #Shorts)',
    is_short_default: false,
    privacy_default: 'public',
    title_rules: 'Short punchy English title, max 70 chars, zero Indonesian words, jangan pakai #Shorts.',
    caption_template: '{hook}\n\n{cta}\n\n{hashtags}',
    cta: 'Follow MoodByte for daily retro motivation!',
    hashtags: '#MoodByte #Motivation #RetroGaming #KeepGoing #Mindset',
    cadence_per_day: 1,
    slots_wib: ['07:00'],
    notes: 'Page MoodByte langsung publik; tanpa tag #Shorts.',
  },
  'yt-askhila': {
    name: 'YouTube — Askhila Media',
    platform: 'youtube',
    language: 'id',
    audience: 'Indonesia / Bobotoh Persib',
    format: 'Long-form 16:9 (atau Shorts prime time 19:00 WIB)',
    is_short_default: false,
    privacy_default: 'public',
    title_rules: 'Judul Bahasa Indonesia yang menarik & sopan, tanpa clickbait berlebihan.',
    caption_template: '{hook}\n\n{cta}\n\n{hashtags}',
    cta: 'Jangan lupa like, komen, dan subscribe Askhila Media! Bobotoh sejati merapat!',
    hashtags: '#Persib #Bobotoh #AskhilaMedia #PersibBandung',
    cadence_per_day: 1,
    slots_wib: ['19:00'],
    notes: 'Video long-form analisis & info Persib Bandung (animasi maskot blob). Disarankan pakai thumbnail custom.',
  },
  'blogger-teknopedia': {
    name: 'Blogger — Teknopedia (diteknopedia.my.id)',
    platform: 'blogger',
    content_type: 'article',
    blog_domain: 'diteknopedia.my.id',
    blogger_login_hint: 'yogihermawan1710@gmail.com',
    language: 'id',
    audience: 'Pembaca Indonesia (pemula hingga praktisi teknologi praktis, AI gratis, tutorial digital)',
    format: 'Artikel Blog HTML (Blogger — teks + URL gambar ter-host; v1 tanpa upload gambar)',
    is_short_default: false,
    privacy_default: 'n/a',
    title_rules: 'Judul Bahasa Indonesia yang jelas & informatif, niche teknologi praktis/AI/tutorial digital, larang clickbait generik dan klaim tanpa sumber.',
    caption_template: '<h2>{judul}</h2>\n<p>{pembuka}</p>',
    cta: 'Bagikan artikel ini bila bermanfaat dan baca tutorial AI & teknologi praktis lainnya di Teknopedia.',
    hashtags: 'Teknologi, AI, Tutorial',
    cadence_per_day: 1,
    slots_wib: ['09:53'],
    schedule_days_wib: [1, 3, 5], // Senin, Rabu, Jumat ~09:53 WIB (3 artikel/minggu)
    notes: 'HANYA artikel teks HTML (bukan video). Wajib lolos cek fakta dasar (angka, nama produk, tanggal) & pending_approval sebelum publish. JANGAN ubah deskripsi blog live.',
  },
};

const DEFAULT_TEMPLATES = {
  'fb-moodbyte': { cta: DEFAULT_DESTINATION_RULES['fb-moodbyte'].cta, hashtags: DEFAULT_DESTINATION_RULES['fb-moodbyte'].hashtags },
  'yt-moodbyte': { cta: DEFAULT_DESTINATION_RULES['yt-moodbyte'].cta, hashtags: DEFAULT_DESTINATION_RULES['yt-moodbyte'].hashtags },
  'yt-askhila': { cta: DEFAULT_DESTINATION_RULES['yt-askhila'].cta, hashtags: DEFAULT_DESTINATION_RULES['yt-askhila'].hashtags },
  'blogger-teknopedia': { cta: DEFAULT_DESTINATION_RULES['blogger-teknopedia'].cta, hashtags: DEFAULT_DESTINATION_RULES['blogger-teknopedia'].hashtags },
};

function normalizeSlotsWib(slots, fallback) {
  const arr = Array.isArray(slots)
    ? slots
    : String(slots || '').split(/[,\s]+/).filter(Boolean);
  const valid = [...new Set(arr.map(s => String(s).trim()).filter(s => /^([01]\d|2[0-3]):[0-5]\d$/.test(s)))].sort();
  return valid.length ? valid : (fallback || ['07:00']);
}

// ---- Dynamic Destinations Registry (FB Pages + YT Channels) ----
const DEFAULT_DESTINATIONS = {
  'yt-moodbyte': Object.assign({
    id: 'yt-moodbyte',
    active: true,
    preupload_enabled: true, // Rollout Fase 1: hanya yt-moodbyte aktif default
    owner_agent: 'vigay',
    env_token_key: 'YT_MOODBYTE_REFRESH_TOKEN',
    description: 'Channel YouTube Shorts motivasi platformer retro (bahasa Inggris, audiens internasional).',
  }, DEFAULT_DESTINATION_RULES['yt-moodbyte']),
  'fb-moodbyte': Object.assign({
    id: 'fb-moodbyte',
    active: true,
    preupload_enabled: false, // Facebook Fase 2 — tidak aktif
    page_id: FB_PAGE_ID,
    owner_agent: 'jkowi',
    env_token_key: 'FB_MOODBYTE_PAGE_TOKEN',
    description: 'Facebook Page MoodByte motivasi platformer retro (bahasa Inggris).',
  }, DEFAULT_DESTINATION_RULES['fb-moodbyte']),
  'yt-askhila': Object.assign({
    id: 'yt-askhila',
    active: true,
    preupload_enabled: false,
    owner_agent: 'vigay',
    env_token_key: 'YT_ASKHILA_REFRESH_TOKEN',
    description: 'Channel YouTube Askhila Media — video long-form analisis & info Persib Bandung, animasi maskot blob (bahasa Indonesia).',
  }, DEFAULT_DESTINATION_RULES['yt-askhila']),
  'blogger-teknopedia': Object.assign({
    id: 'blogger-teknopedia',
    active: true,
    preupload_enabled: false,
    owner_agent: 'yogi',
    env_token_key: 'BLOGGER_REFRESH_TOKEN',
    blog_id: CFG.BLOGGER_BLOG_ID || '',
    description: 'Blog Teknopedia (diteknopedia.my.id) di platform Blogger — artikel teknologi praktis, AI, & tutorial digital Bahasa Indonesia (Senin/Rabu/Jumat 09:53 WIB).',
  }, DEFAULT_DESTINATION_RULES['blogger-teknopedia']),
};

function readDestinationsMap() {
  let saved = {};
  try {
    const raw = JSON.parse(fs.readFileSync(DESTINATIONS_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) saved = raw;
  } catch (e) {}
  // Baca juga shared-knowledge.json untuk menjaga sinkronisasi rule yang pernah diedit
  let kRules = {};
  try {
    const kRaw = JSON.parse(fs.readFileSync(KNOWLEDGE_FILE, 'utf8'));
    if (kRaw && kRaw.destination_rules && typeof kRaw.destination_rules === 'object') kRules = kRaw.destination_rules;
  } catch (e) {}

  const out = {};
  const allIds = [...new Set([...Object.keys(DEFAULT_DESTINATIONS), ...Object.keys(saved)])];
  for (const id of allIds) {
    const def = DEFAULT_DESTINATIONS[id] || {
      id,
      name: id,
      platform: id.startsWith('fb-') ? 'facebook' : (id.startsWith('blogger-') ? 'blogger' : 'youtube'),
      active: true,
      owner_agent: id.startsWith('fb-') ? 'jkowi' : (id.startsWith('blogger-') ? 'yogi' : 'vigay'),
      env_token_key: id.startsWith('blogger-')
        ? ('BLOGGER_' + id.replace(/^blogger-/i, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_') + '_REFRESH_TOKEN')
        : ((id.startsWith('fb-') ? 'FB_' : 'YT_') + id.replace(/^(fb|yt)-/i, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_') + (id.startsWith('fb-') ? '_PAGE_TOKEN' : '_REFRESH_TOKEN')),
      language: 'id',
      audience: 'Indonesia',
      format: id.startsWith('fb-') ? 'Reels / Video Pendek' : 'YouTube Video',
      is_short_default: false,
      privacy_default: 'public',
      title_rules: 'Judul menarik, singkat, sopan, tanpa clickbait.',
      caption_template: '{hook}\n\n{cta}\n\n{hashtags}',
      cta: '',
      hashtags: '',
      cadence_per_day: 1,
      slots_wib: ['19:00'],
      notes: '',
      description: '',
    };
    const merged = Object.assign({}, def, kRules[id] || {}, saved[id] || {});
    merged.id = id;
    merged.active = merged.active !== false;
    merged.slots_wib = normalizeSlotsWib(merged.slots_wib, def.slots_wib);
    merged.cadence_per_day = Math.max(1, parseInt(merged.cadence_per_day || merged.slots_wib.length || 1, 10) || 1);
    merged.language = merged.language === 'en' ? 'en' : 'id';
    if (merged.platform === 'blogger') {
      merged.content_type = 'article';
      merged.privacy_default = 'n/a';
      merged.is_short_default = false;
      merged.blog_id = merged.blog_id || CFG.BLOGGER_BLOG_ID || '';
      merged.preupload_enabled = typeof merged.preupload_enabled === 'boolean' ? merged.preupload_enabled : false;
    } else if (merged.platform === 'facebook') {
      merged.content_type = 'video';
      merged.privacy_default = ['public', 'unlisted', 'private'].includes(merged.privacy_default) ? merged.privacy_default : 'public';
      merged.is_short_default = !!merged.is_short_default;
      merged.preupload_enabled = false; // Fase 2 — Facebook selalu nonaktif di Fase 1
    } else {
      merged.content_type = 'video';
      merged.privacy_default = ['public', 'unlisted', 'private'].includes(merged.privacy_default) ? merged.privacy_default : 'public';
      merged.is_short_default = !!merged.is_short_default;
      merged.preupload_enabled = typeof merged.preupload_enabled === 'boolean'
        ? merged.preupload_enabled
        : (id === 'yt-moodbyte');
    }
    out[id] = merged;
  }
  return out;
}

function saveDestinationsMap(map) {
  atomicWriteFile(DESTINATIONS_FILE, JSON.stringify(map, null, 2));
}

function listDestinations(includeInactive) {
  const map = readDestinationsMap();
  const list = Object.values(map).map(d => Object.assign({}, d, {
    has_token: !!(d.env_token_key && CFG[d.env_token_key]) || (d.platform === 'blogger' && !!CFG.BLOGGER_REFRESH_TOKEN),
  }));
  return includeInactive ? list : list.filter(d => d.active !== false);
}

function getDestination(id) {
  const map = readDestinationsMap();
  const d = map[String(id || '').trim()];
  if (!d) return null;
  return Object.assign({}, d, { has_token: !!(d.env_token_key && CFG[d.env_token_key]) });
}

function isValidDestination(id) {
  return !!getDestination(id);
}

function createDestination(input, user) {
  const src = input && typeof input === 'object' ? input : {};
  const platform = src.platform === 'facebook' ? 'facebook' : (src.platform === 'youtube' ? 'youtube' : (src.platform === 'blogger' ? 'blogger' : ''));
  if (!platform) throw new Error('platform harus "facebook", "youtube", atau "blogger"');
  const rawSlug = String(src.id || src.slug || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!rawSlug || rawSlug.length < 3) throw new Error('id/slug destinasi minimal 3 karakter (huruf kecil/angka/-)');
  const prefix = platform === 'facebook' ? 'fb-' : (platform === 'blogger' ? 'blogger-' : 'yt-');
  const id = rawSlug.startsWith(prefix) ? rawSlug : (prefix + rawSlug);
  if (id.length > 44) throw new Error('id destinasi maksimal 44 karakter');
  const map = readDestinationsMap();
  if (map[id]) throw new Error('destinasi sudah ada: ' + id);
  const name = String(src.name || '').trim();
  if (!name) throw new Error('nama Page / Channel / Blog wajib diisi');
  const pageId = platform === 'facebook' ? String(src.page_id || '').trim() : '';
  if (platform === 'facebook' && !/^\d{5,30}$/.test(pageId)) {
    throw new Error('Facebook Page ID wajib berupa angka (5-30 digit)');
  }
  const slugKey = id.replace(/^(fb|yt|blogger)-/, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const envTokenKey = platform === 'facebook'
    ? ('FB_' + slugKey + '_PAGE_TOKEN')
    : (platform === 'blogger' ? ('BLOGGER_' + slugKey + '_REFRESH_TOKEN') : ('YT_' + slugKey + '_REFRESH_TOKEN'));
  const slots = normalizeSlotsWib(src.slots_wib, platform === 'facebook' ? ['07:00'] : (platform === 'blogger' ? ['09:53'] : ['19:00']));
  const rec = {
    id,
    name,
    platform,
    content_type: platform === 'blogger' ? 'article' : 'video',
    page_id: pageId || undefined,
    blog_domain: platform === 'blogger' ? String(src.blog_domain || '').trim() : undefined,
    blog_id: platform === 'blogger' ? String(src.blog_id || '').trim() : undefined,
    active: true,
    preupload_enabled: (platform === 'facebook') ? false : !!src.preupload_enabled,
    owner_agent: String(src.owner_agent || (platform === 'facebook' ? 'jkowi' : (platform === 'blogger' ? 'yogi' : 'vigay'))).trim().toLowerCase(),
    env_token_key: envTokenKey,
    description: String(src.description || '').trim(),
    language: src.language === 'en' ? 'en' : 'id',
    audience: String(src.audience || (src.language === 'en' ? 'International' : 'Indonesia')).trim(),
    format: String(src.format || (platform === 'facebook' ? 'Reels / Video Pendek' : (platform === 'blogger' ? 'Artikel Blog HTML' : 'YouTube Video'))).trim(),
    is_short_default: platform === 'blogger' ? false : !!src.is_short_default,
    privacy_default: platform === 'blogger' ? 'n/a' : (['public', 'unlisted', 'private'].includes(src.privacy_default) ? src.privacy_default : 'public'),
    title_rules: String(src.title_rules || 'Judul menarik, singkat, sopan, tanpa clickbait.').trim(),
    caption_template: String(src.caption_template || '{hook}\n\n{cta}\n\n{hashtags}').trim(),
    cta: String(src.cta || '').trim(),
    hashtags: String(src.hashtags || '').trim(),
    cadence_per_day: Math.max(1, parseInt(src.cadence_per_day || slots.length, 10) || slots.length),
    slots_wib: slots,
    notes: String(src.notes || '').trim(),
    created_by: user || 'yogi',
    created_at: new Date().toISOString(),
  };
  if (src.token && String(src.token).trim()) {
    updateEnvKey(envTokenKey, String(src.token).trim());
  }
  map[id] = rec;
  saveDestinationsMap(map);
  // Sinkronkan juga ke shared-knowledge.json
  const k = readKnowledge();
  k.destination_rules[id] = rec;
  k.templates[id] = { cta: rec.cta, hashtags: rec.hashtags };
  saveKnowledge(k);
  return getDestination(id);
}

function updateDestination(id, patch) {
  const map = readDestinationsMap();
  if (!map[id]) throw new Error('destinasi tidak ditemukan: ' + id);
  const cur = map[id];
  const src = patch && typeof patch === 'object' ? patch : {};
  const next = Object.assign({}, cur);
  if (src.name != null && String(src.name).trim()) next.name = String(src.name).trim();
  if (src.description != null) next.description = String(src.description).trim();
  if (typeof src.active === 'boolean') next.active = src.active;
  if (typeof src.preupload_enabled === 'boolean') {
    if (cur.platform === 'facebook' && src.preupload_enabled) {
      throw new Error('preupload_enabled untuk Facebook dijadwalkan untuk Fase 2 — belum diaktifkan saat ini');
    }
    next.preupload_enabled = cur.platform === 'facebook' ? false : src.preupload_enabled;
  }
  if (src.owner_agent != null && String(src.owner_agent).trim()) next.owner_agent = String(src.owner_agent).trim().toLowerCase();
  if (cur.platform === 'facebook' && src.page_id != null && String(src.page_id).trim()) {
    if (!/^\d{5,30}$/.test(String(src.page_id).trim())) throw new Error('Facebook Page ID harus berupa angka');
    next.page_id = String(src.page_id).trim();
  }
  if (cur.platform === 'blogger') {
    if (src.blog_id != null) next.blog_id = String(src.blog_id).trim();
    if (src.blog_domain != null) next.blog_domain = String(src.blog_domain).trim();
    if (Array.isArray(src.schedule_days_wib)) {
      next.schedule_days_wib = src.schedule_days_wib.map(Number).filter(n => !isNaN(n) && n >= 0 && n <= 6);
    }
  }
  if (src.language === 'en' || src.language === 'id') next.language = src.language;
  if (src.audience != null) next.audience = String(src.audience).trim();
  if (src.format != null) next.format = String(src.format).trim();
  if (typeof src.is_short_default === 'boolean') next.is_short_default = src.is_short_default;
  if (['public', 'unlisted', 'private'].includes(src.privacy_default)) next.privacy_default = src.privacy_default;
  if (src.title_rules != null) next.title_rules = String(src.title_rules).trim();
  if (src.caption_template != null) next.caption_template = String(src.caption_template).trim();
  if (src.cta != null) next.cta = String(src.cta).trim();
  if (src.hashtags != null) next.hashtags = String(src.hashtags).trim();
  if (src.notes != null) next.notes = String(src.notes).trim();
  if (src.slots_wib != null) next.slots_wib = normalizeSlotsWib(src.slots_wib, cur.slots_wib);
  if (src.cadence_per_day != null) {
    const n = parseInt(src.cadence_per_day, 10);
    if (!isNaN(n) && n >= 1 && n <= 12) next.cadence_per_day = n;
  } else if (src.slots_wib != null) {
    next.cadence_per_day = next.slots_wib.length;
  }
  if (src.token != null && String(src.token).trim()) {
    updateEnvKey(next.env_token_key, String(src.token).trim());
    next.token_updated_at = new Date().toISOString();
  }
  if (src.token_updated_at != null) next.token_updated_at = String(src.token_updated_at);
  next.updated_at = new Date().toISOString();
  map[id] = next;
  saveDestinationsMap(map);
  // Sinkronkan ke shared-knowledge.json
  const k = readKnowledge();
  k.destination_rules[id] = next;
  k.templates[id] = { cta: next.cta, hashtags: next.hashtags };
  saveKnowledge(k);
  return getDestination(id);
}

// ---- Dynamic Agents Profiles Registry ----
const DEFAULT_AGENTS = {
  yogi: { username: 'yogi', display_name: 'Yogi (Owner)', role: 'owner', description: 'Pemilik & approver utama semua konten KontenHub.', full_access: true, can_approve: true, allow_self_approve: true },
  jkowi: { username: 'jkowi', display_name: 'Jkowi', role: 'poster_fb', description: 'Agen Facebook Page, kurasi video, reviewer/approver konten, & koordinasi profil utama.', full_access: false, can_approve: true, allow_self_approve: false },
  vigay: { username: 'vigay', display_name: 'Vigay', role: 'poster_yt', description: 'Agen YouTube, penjadwalan slot, caption, & analitik.', full_access: false, can_approve: false, allow_self_approve: false },
};

function normalizeAgentProfile(uname, raw) {
  const base = DEFAULT_AGENTS[uname] || { username: uname, display_name: uname, role: 'agent', description: '', full_access: false, can_approve: false, allow_self_approve: false };
  const merged = Object.assign({}, base, raw || {});
  merged.username = uname;
  if (uname === 'yogi') {
    merged.full_access = true;
    merged.can_approve = true;
    merged.allow_self_approve = true;
  } else {
    merged.full_access = !!merged.full_access;
    if (merged.full_access) {
      merged.can_approve = true;
      merged.allow_self_approve = true;
    } else {
      merged.can_approve = !!merged.can_approve;
      merged.allow_self_approve = merged.can_approve && !!merged.allow_self_approve;
    }
  }
  return merged;
}

function readAgentsRaw() {
  let saved = {};
  try {
    const raw = JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) saved = raw;
  } catch (e) {}
  const out = {};
  const keys = new Set([...Object.keys(DEFAULT_AGENTS), ...Object.keys(saved)]);
  for (const k of keys) out[k] = normalizeAgentProfile(k, saved[k]);
  return out;
}

function getAgentProfile(username) {
  const uname = String(username || '').toLowerCase();
  const map = readAgentsRaw();
  return map[uname] || normalizeAgentProfile(uname, null);
}

function hasFullAccess(username) {
  const uname = String(username || '').toLowerCase();
  if (!uname) return false;
  if (uname === 'yogi') return true;
  return !!getAgentProfile(uname).full_access;
}

function isFacebookTarget(target) {
  const t = String(target || '').toLowerCase();
  if (!t) return false;
  const dest = getDestination(t);
  if (dest) return dest.platform === 'facebook';
  return t.startsWith('fb-');
}

function isYouTubeTarget(target) {
  const t = String(target || '').toLowerCase();
  if (!t) return false;
  const dest = getDestination(t);
  if (dest) return dest.platform === 'youtube';
  return t.startsWith('yt-');
}

function isBloggerTarget(target) {
  const t = String(target || '').toLowerCase();
  if (!t) return false;
  const dest = getDestination(t);
  if (dest) return dest.platform === 'blogger';
  return t.startsWith('blogger-');
}

function canUserUnapprove(username) {
  const uname = String(username || '').toLowerCase();
  return uname === 'yogi' || uname === 'jkowi';
}

function isNonPosterAgent(username) {
  const uname = String(username || '').toLowerCase();
  return uname === 'teddai';
}

function canUserRequestRevision(username, job) {
  const uname = String(username || '').toLowerCase();
  if (!uname) return false;
  // Teddai adalah Analis/QC: boleh memberi catatan/revisi (request-revision), TIDAK boleh approve/publish
  if (uname === 'teddai') return true;
  return canUserApprove(uname, job);
}

function canUserApprove(username, job) {
  const uname = String(username || '').toLowerCase();
  if (!uname) return false;
  // ATURAN KERAS FACEBOOK & BLOGGER: job target fb-* dan blogger-* HANYA boleh di-approve oleh yogi atau jkowi
  // (Teddai, Vigay, atau akun lain DITOLAK walau punya flag can_approve di agents.json)
  if (job && (isFacebookTarget(job.target) || isBloggerTarget(job.target))) {
    return uname === 'yogi' || uname === 'jkowi';
  }
  // Teddai adalah Analis/QC, bukan approver konten Facebook (dan bukan poster)
  if (hasFullAccess(uname)) return true;
  // Alur YouTube: Vigay tetap boleh self-approve job YouTube buatannya sendiri
  if (job && isYouTubeTarget(job.target) && uname === 'vigay' && String(job.created_by || '').toLowerCase() === 'vigay') {
    return true;
  }
  const prof = getAgentProfile(uname);
  if (!prof.can_approve) return false;
  if (job && job.created_by && String(job.created_by).toLowerCase() === uname && !prof.allow_self_approve) {
    return false;
  }
  return true;
}

function listApproversForJob(job, activeUsernames) {
  const users = Array.isArray(activeUsernames) ? activeUsernames : Object.keys(readAgentsRaw());
  const out = [];
  for (const u of users) {
    if (canUserApprove(u, job)) out.push(u);
  }
  return out;
}

function saveAgentProfile(username, patch) {
  const uname = String(username || '').toLowerCase();
  const map = readAgentsRaw();
  const cur = map[uname] || normalizeAgentProfile(uname, { created_at: new Date().toISOString() });
  const src = patch && typeof patch === 'object' ? patch : {};
  const next = Object.assign({}, cur);
  if (src.display_name != null && String(src.display_name).trim()) next.display_name = String(src.display_name).trim();
  if (src.role != null && String(src.role).trim()) next.role = String(src.role).trim();
  if (src.description != null) next.description = String(src.description).trim();
  if (uname !== 'yogi') {
    if (typeof src.full_access === 'boolean') next.full_access = src.full_access;
    if (typeof src.can_approve === 'boolean') next.can_approve = src.can_approve;
    if (typeof src.allow_self_approve === 'boolean') next.allow_self_approve = src.allow_self_approve;
    if (next.full_access) {
      next.can_approve = true;
      next.allow_self_approve = true;
    } else if (!next.can_approve) {
      next.allow_self_approve = false;
    }
  } else {
    next.full_access = true;
    next.can_approve = true;
    next.allow_self_approve = true;
  }
  next.updated_at = new Date().toISOString();
  map[uname] = next;
  atomicWriteFile(AGENTS_FILE, JSON.stringify(map, null, 2));
  return next;
}

// ---- Content Bank (AI Research & Trending Ideas + Quality Gate Workflow) ----
const VALID_CONTENT_STATUSES = ['unverified', 'idea', 'approved', 'task', 'rejected', 'assigned', 'produced', 'archived'];
const VALID_CONFIDENCE_LEVELS = ['tinggi', 'sedang', 'rendah'];

function normalizeContentBankItem(raw) {
  const it = Object.assign({}, raw || {});
  if (!VALID_CONTENT_STATUSES.includes(it.status)) it.status = 'idea';
  if (!VALID_CONFIDENCE_LEVELS.includes(it.confidence)) it.confidence = 'sedang';
  if (!it.source_name && it.source_trend) it.source_name = it.source_trend;
  if (!it.source_trend && it.source_name) it.source_trend = it.source_name;
  if (it.source_url == null) it.source_url = '';
  if (!it.research_date) it.research_date = toWibDateStr(it.created_at) || todayWibStr();
  if (!it.data_date) it.data_date = it.research_date;
  if (!it.fact_status) it.fact_status = 'no_claim';
  if (typeof it.source_valid !== 'boolean') it.source_valid = !!it.source_name;
  if (it.reject_reason == null) it.reject_reason = '';
  if (!Array.isArray(it.flags)) it.flags = [];
  return it;
}

function listContentBank(filter) {
  let items = [];
  try {
    const raw = JSON.parse(fs.readFileSync(CONTENT_BANK_FILE, 'utf8'));
    if (Array.isArray(raw)) items = raw.map(normalizeContentBankItem);
  } catch (e) {}
  const f = filter && typeof filter === 'object' ? filter : {};
  if (f.target) items = items.filter(i => i.target === f.target);
  if (f.confidence) items = items.filter(i => i.confidence === f.confidence);
  if (f.status === 'all') {
    // tampilkan semua termasuk unverified & rejected
  } else if (f.status) {
    items = items.filter(i => i.status === f.status);
  } else if (!f.include_hidden) {
    // Default daftar siap pakai: sembunyikan unverified & rejected
    items = items.filter(i => i.status !== 'unverified' && i.status !== 'rejected');
  }
  return items.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
}

function saveContentBankAll(items) {
  atomicWriteFile(CONTENT_BANK_FILE, JSON.stringify(items.slice(0, 250), null, 2));
}

function addContentBankItems(newItems, byUser) {
  const existing = listContentBank({ status: 'all' });
  const seenTitles = new Set(existing.map(x => String(x.title || '').toLowerCase().trim() + '|' + String(x.target || '')));
  const created = [];
  const now = new Date().toISOString();
  const today = todayWibStr();
  for (const raw of (Array.isArray(newItems) ? newItems : [])) {
    if (!raw || typeof raw !== 'object') continue;
    const title = String(raw.title || '').trim().slice(0, 160);
    if (!title) continue;
    const target = String(raw.target || 'umum').trim();
    const key = title.toLowerCase() + '|' + target;
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    const sourceName = String(raw.source_name || raw.source_trend || '').trim().slice(0, 180);
    const item = normalizeContentBankItem({
      id: 'cb-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
      target,
      title,
      hook: String(raw.hook || '').trim().slice(0, 200),
      angle: String(raw.angle || '').trim().slice(0, 500),
      why_trending: String(raw.why_trending || '').trim().slice(0, 300),
      source_trend: sourceName,
      source_name: sourceName,
      source_url: String(raw.source_url || '').trim().slice(0, 400),
      research_date: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.research_date || '')) ? String(raw.research_date) : today,
      data_date: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.data_date || '')) ? String(raw.data_date) : today,
      confidence: VALID_CONFIDENCE_LEVELS.includes(raw.confidence) ? raw.confidence : 'sedang',
      fact_status: String(raw.fact_status || 'no_claim'),
      source_valid: typeof raw.source_valid === 'boolean' ? raw.source_valid : !!sourceName,
      reject_reason: String(raw.reject_reason || '').trim().slice(0, 400),
      flags: Array.isArray(raw.flags) ? raw.flags.map(String).slice(0, 10) : [],
      duplicate_of: raw.duplicate_of || null,
      language: raw.language === 'id' ? 'id' : (raw.language === 'en' ? 'en' : ''),
      status: VALID_CONTENT_STATUSES.includes(raw.status) ? raw.status : 'idea',
      notes: String(raw.notes || '').trim().slice(0, 500),
      task_id: raw.task_id || null,
      created_by: byUser || 'ai',
      created_at: now,
      updated_at: now,
    });
    existing.unshift(item);
    created.push(item);
  }
  if (created.length) saveContentBankAll(existing);
  return created;
}

function getContentBankItem(id) {
  return listContentBank({ status: 'all' }).find(i => i.id === id) || null;
}

function updateContentBankItem(id, patch) {
  const items = listContentBank({ status: 'all' });
  const idx = items.findIndex(i => i.id === id);
  if (idx < 0) return null;
  const cur = items[idx];
  const src = patch && typeof patch === 'object' ? patch : {};
  const next = Object.assign({}, cur);
  if (src.title != null && String(src.title).trim()) next.title = String(src.title).trim().slice(0, 160);
  if (src.hook != null) next.hook = String(src.hook).trim().slice(0, 200);
  if (src.angle != null) next.angle = String(src.angle).trim().slice(0, 500);
  if (src.why_trending != null) next.why_trending = String(src.why_trending).trim().slice(0, 300);
  if (src.source_name != null) { next.source_name = String(src.source_name).trim().slice(0, 180); next.source_trend = next.source_name; }
  if (src.source_url != null) next.source_url = String(src.source_url).trim().slice(0, 400);
  if (src.research_date != null && /^\d{4}-\d{2}-\d{2}$/.test(String(src.research_date))) next.research_date = String(src.research_date);
  if (src.data_date != null && /^\d{4}-\d{2}-\d{2}$/.test(String(src.data_date))) next.data_date = String(src.data_date);
  if (src.confidence != null && VALID_CONFIDENCE_LEVELS.includes(src.confidence)) next.confidence = src.confidence;
  if (src.fact_status != null) next.fact_status = String(src.fact_status);
  if (typeof src.source_valid === 'boolean') next.source_valid = src.source_valid;
  if (src.reject_reason != null) next.reject_reason = String(src.reject_reason).trim().slice(0, 400);
  if (Array.isArray(src.flags)) next.flags = src.flags.map(String).slice(0, 10);
  if (src.status != null && VALID_CONTENT_STATUSES.includes(src.status)) next.status = src.status;
  if (src.approved_by !== undefined) next.approved_by = src.approved_by;
  if (src.approved_at !== undefined) next.approved_at = src.approved_at;
  if (src.rejected_by !== undefined) next.rejected_by = src.rejected_by;
  if (src.rejected_at !== undefined) next.rejected_at = src.rejected_at;
  if (src.notes != null) next.notes = String(src.notes).trim().slice(0, 500);
  if (src.task_id !== undefined) next.task_id = src.task_id || null;
  if (src.target != null && String(src.target).trim()) next.target = String(src.target).trim();
  next.updated_at = new Date().toISOString();
  items[idx] = normalizeContentBankItem(next);
  saveContentBankAll(items);
  return items[idx];
}

function deleteContentBankItem(id) {
  const items = listContentBank({ status: 'all' });
  const filtered = items.filter(i => i.id !== id);
  if (filtered.length === items.length) return false;
  saveContentBankAll(filtered);
  return true;
}

const DEFAULT_AI_SCHEDULE = {
  morning_brief_enabled: true,
  morning_brief_time: '07:00',
  morning_brief_channel: 'umum',
  include_research: true,
  last_morning_brief_date: null,
  last_morning_brief_at: null,
};

function normalizeBriefTime(val) {
  const s = String(val || '').trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return '07:00';
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return '07:00';
  return String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
}

function getAiScheduleConfig() {
  const k = readKnowledge();
  const cur = (k && k.ai_schedule && typeof k.ai_schedule === 'object') ? k.ai_schedule : {};
  const merged = Object.assign({}, DEFAULT_AI_SCHEDULE, cur);
  merged.morning_brief_enabled = merged.morning_brief_enabled !== false;
  merged.morning_brief_time = normalizeBriefTime(merged.morning_brief_time);
  merged.include_research = merged.include_research !== false;
  merged.morning_brief_channel = String(merged.morning_brief_channel || 'umum').toLowerCase();
  return merged;
}

function saveAiScheduleConfig(patch) {
  const k = readKnowledge();
  const cur = getAiScheduleConfig();
  const src = patch && typeof patch === 'object' ? patch : {};
  const next = Object.assign({}, cur);
  if (typeof src.morning_brief_enabled === 'boolean') next.morning_brief_enabled = src.morning_brief_enabled;
  if (src.morning_brief_time != null) next.morning_brief_time = normalizeBriefTime(src.morning_brief_time);
  if (typeof src.include_research === 'boolean') next.include_research = src.include_research;
  if (src.morning_brief_channel != null && String(src.morning_brief_channel).trim()) {
    const ch = String(src.morning_brief_channel).trim().toLowerCase().replace(/^#+/, '');
    if (getDiscussionChannels().includes(ch)) next.morning_brief_channel = ch;
  }
  if (src.last_morning_brief_date !== undefined) next.last_morning_brief_date = src.last_morning_brief_date;
  if (src.last_morning_brief_at !== undefined) next.last_morning_brief_at = src.last_morning_brief_at;
  k.ai_schedule = next;
  saveKnowledge(k);
  return next;
}

// ---- Dynamic Discussion Channels ----
function getDiscussionChannels() {
  let k = null;
  try { k = JSON.parse(fs.readFileSync(KNOWLEDGE_FILE, 'utf8')); } catch (e) {}
  const extra = (k && Array.isArray(k.discussion_channels)) ? k.discussion_channels : [];
  return [...new Set([...VALID_CHANNELS, ...extra.map(c => String(c).toLowerCase()).filter(c => /^[a-z0-9_-]{2,32}$/.test(c))])];
}

function addDiscussionChannel(channelName) {
  const clean = String(channelName || '').trim().toLowerCase().replace(/^#+/, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z0-9_-]{2,32}$/.test(clean)) throw new Error('nama channel harus 2-32 karakter (huruf kecil, angka, -, _)');
  const k = readKnowledge();
  const list = getDiscussionChannels();
  if (!list.includes(clean)) list.push(clean);
  k.discussion_channels = list;
  saveKnowledge(k);
  return { channel: clean, channels: list };
}

function readKnowledge() {
  let k = null;
  try { k = JSON.parse(fs.readFileSync(KNOWLEDGE_FILE, 'utf8')); } catch (e) {}
  if (!k || typeof k !== 'object') {
    k = {
      brand: 'MoodByte: video motivasi platformer retro ±30 detik untuk penonton berbahasa Inggris, tanpa voice/dialog, visual storytelling + SFX. Askhila Media: video long-form analisis & info Persib Bandung (animasi maskot blob), Bahasa Indonesia. Musik dangdut koplo SUDAH TIDAK diproduksi.',
      rules: [
        'Jangan posting ke profil utama dari aplikasi (hanya Pages + YT).',
        'Video final wajib di NAS dulu sebelum posting.',
        'Setiap destinasi mengikuti rule bahasanya masing-masing (MoodByte English, Askhila Indonesia); sopan, tanpa clickbait.',
      ],
      platforms: {
        fb_moodbyte: 'Page MoodByte, langsung publik.',
        yt_moodbyte: 'Shorts, default public, 2x/hari 00:00 + 07:00 WIB.',
        yt_askhila: 'Long-form 16:9 / Shorts 19:00 WIB, default public.',
      },
    };
  }
  const destMap = readDestinationsMap();
  k.destination_rules = destMap;
  k.templates = {};
  for (const [target, d] of Object.entries(destMap)) {
    k.templates[target] = { cta: d.cta || '', hashtags: d.hashtags || '' };
  }
  k.discussion_channels = [...new Set([...VALID_CHANNELS, ...(Array.isArray(k.discussion_channels) ? k.discussion_channels : [])])];
  return k;
}

function getDestinationRule(target) {
  const d = getDestination(target);
  return d || DEFAULT_DESTINATIONS['yt-moodbyte'];
}

function updateDestinationRule(target, patch) {
  return updateDestination(target, patch);
}

function saveKnowledge(k) {
  atomicWriteFile(KNOWLEDGE_FILE, JSON.stringify(k, null, 2));
}

module.exports = {
  VALID_TARGETS, VALID_CHANNELS, VALID_VIDEO_STATUSES, isValidId,
  jobPath, listJobs, getJob, saveJob, deleteJobFile, sanitizeJobInput, addJob, applyJobPatch, enrichJobWib, validateYouTubeJobInput, checkYouTubeJobGate, probeMp4File,
  summarizeJobForList, archiveOldPostedJobs, listArchivedJobs,
  invalidateDirCache, invalidateMediaCache, clearStoreCache, getStoreCacheStats, rotateLogIfNeeded,
  msgPath, listMessages, getMessage, saveMessage, deleteMessageFile, addMessage,
  discussionPath, listDiscussions, getDiscussion, saveDiscussion, deleteDiscussionFile,
  addDiscussion, markChannelRead, countUnreadDiscussions, extractMentions,
  taskPath, listTasks, getTask, saveTask, taskEvent, addTask,
  listNasVideos, resolveVideo, readVideoMeta, setVideoMeta,
  listThumbnails, resolveThumbnail, saveUploadedThumbnail,
  logActivity, readActivity,
  aiLog, aiUsageToday, aiUsageStats,
  readKnowledge, saveKnowledge, getDestinationRule, updateDestinationRule,
  listDestinations, getDestination, isValidDestination, createDestination, updateDestination,
  getAgentProfile, saveAgentProfile, readAgentsRaw, hasFullAccess, canUserApprove, canUserRequestRevision, canUserUnapprove, isFacebookTarget, isYouTubeTarget, isBloggerTarget, isNonPosterAgent, listApproversForJob,
  VALID_CONTENT_STATUSES, VALID_CONFIDENCE_LEVELS,
  listContentBank, addContentBankItems, getContentBankItem, updateContentBankItem, deleteContentBankItem,
  getAiScheduleConfig, saveAiScheduleConfig, normalizeBriefTime,
  getDiscussionChannels, addDiscussionChannel,
  DEFAULT_TEMPLATES, DEFAULT_DESTINATION_RULES, normalizeSlotsWib,
};
