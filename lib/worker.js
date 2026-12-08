// Queue worker: FIFO execution, transient network auto-retry with backoff, double-post protection, and startup recovery
'use strict';

const fs = require('fs');
const { todayWibStr, wibTimeMinutesNow } = require('./config');
const {
  listJobs, saveJob, getDestination, logActivity, addMessage, getAiScheduleConfig, archiveOldPostedJobs,
} = require('./store');
const { postToFacebook, postToYouTube, verifyPostedJob, notifyTelegramAsync, getTokenHealthReport } = require('./integrations');
const { postToBlogger, verifyBloggerPost } = require('./blogger');
const { resolveVideoWithFallback } = require('./drive-fallback');
const { runDailyMorningBrief } = require('./ai-tools');

let WORKER_BUSY = false;
let BRIEF_RUNNING = false;
let LAST_BRIEF_ATTEMPT_MS = 0;
let LAST_TOKEN_WARN_DATE = null;
let LAST_ARCHIVE_DATE = null;
const EXECUTING = new Set(); // id job yang sedang dieksekusi (cegah dobel-posting)
const MAX_AUTO_RETRIES = 2;
const TRANSIENT_RE = /timeout|aborted|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|network|HTTP 5\d\d|HTTP 429/i;

function isTransientError(msg) {
  return TRANSIENT_RE.test(String(msg || ''));
}

async function executeJob(job, opts) {
  opts = opts || {};
  if (!job || !job.id) throw new Error('job tidak valid');
  if (EXECUTING.has(job.id)) return job;
  EXECUTING.add(job.id);
  try {
    if (opts.forceLive) job.dry_run = false;
    job.status = 'posting';
    delete job.retry_after;
    saveJob(job);
    let resolved = null;
    try {
      const dest = getDestination(job.target);
      const isBloggerJob = (dest && dest.platform === 'blogger') || job.job_type === 'article';

      if (isBloggerJob) {
        if (!job.content || !String(job.content).trim()) throw new Error('konten artikel (content) kosong');
        if (!job.title || !String(job.title).trim()) throw new Error('judul artikel wajib diisi');
        if (job.dry_run) {
          job.status = 'dry_run_ok';
          delete job.posted_at;
          job.result = {
            target: job.target,
            title: job.title,
            content_bytes: Buffer.byteLength(String(job.content), 'utf8'),
            labels: job.labels || [],
            is_draft: !!job.is_draft,
            note: 'dry run artikel Blogger — tidak ada publish ke blog.',
          };
          saveJob(job);
          return job;
        }
        const bResult = await postToBlogger(job);
        job.result = bResult;
        job.posted_at = new Date().toISOString();
        delete job.retry_after;
        delete job.last_error;

        // Verifikasi pasca-posting Blogger: jika gagal, tandai 'posted_unverified' (JANGAN klaim sukses palsu!)
        const ver = await verifyBloggerPost(job);
        job.verification = ver;
        if (!ver.ok) {
          job.status = 'posted_unverified';
          saveJob(job);
          const issueTxt = (ver.issues || []).join('; ');
          console.error('[verify] artikel Blogger posted_unverified:', job.id, issueTxt);
          logActivity('system', 'job_posted_unverified', job.id + ' ' + job.target + ' — ' + issueTxt.slice(0, 200));
          const to = new Set(['yogi']);
          if (job.created_by) to.add(job.created_by);
          for (const t of to) {
            addMessage({
              to: t,
              type: 'announcement',
              subject: 'Artikel Blogger posted_unverified: ' + (job.title || job.id),
              body: 'Artikel ' + job.id + ' (' + job.target + ') terkirim ke Blogger API, tapi verifikasi URL GAGAL:\n- ' + (ver.issues || []).join('\n- ') + '\nURL: ' + (bResult.url || '-'),
            }, 'system');
          }
          notifyTelegramAsync('🚨 [KontenHub] Artikel Blogger posted_unverified\nJob: ' + job.id + ' (' + job.target + ')\nJudul: ' + (job.title || '-') + '\nMasalah:\n- ' + (ver.issues || []).join('\n- ') + '\nURL: ' + (bResult.url || '-'));
        } else {
          job.status = 'posted';
          saveJob(job);
          logActivity('system', 'job_posted', job.id + ' ' + job.target + ' [blogger] ' + (job.title || ''));
          const modeLbl = bResult.is_draft ? ' (Draf)' : (bResult.scheduled_on_blogger ? ' (Terjadwal di Blogger)' : '');
          notifyTelegramAsync('✅ [KontenHub] Artikel Blogger Berhasil' + modeLbl + '\nTarget: ' + job.target + '\nJudul: ' + (job.title || '-') + '\nURL: ' + (bResult.url || '-'));
        }
        return job;
      }

      resolved = await resolveVideoWithFallback(job.file);
      const fileAbs = resolved.fileAbs;
      const size = fs.statSync(fileAbs).size;
      job.file_source = resolved.source; // 'nas' | 'drive'
      if (resolved.drive_file_id) job.drive_file_id = resolved.drive_file_id;
      if (job.dry_run) {
        job.status = 'dry_run_ok';
        delete job.posted_at;
        job.result = {
          file: job.file,
          size,
          file_source: resolved.source,
          drive_file_id: resolved.drive_file_id || undefined,
          target: job.target,
          title: job.title || null,
          note: 'dry run — tidak ada posting. Token + file OK (sumber: ' + resolved.source.toUpperCase() + ').',
        };
        saveJob(job);
        return job;
      }
      let result;
      if (dest && dest.platform === 'facebook') result = await postToFacebook(job, fileAbs);
      else if (dest && dest.platform === 'youtube') result = await postToYouTube(job, fileAbs);
      else throw new Error('target tidak dikenal: ' + job.target);
      result = Object.assign({}, result, {
        file_source: resolved.source,
        drive_file_id: resolved.drive_file_id || undefined,
      });
      job.status = 'posted';
      job.posted_at = new Date().toISOString();
      job.result = result;
      delete job.retry_after;
      delete job.last_error;
      saveJob(job);
      logActivity('system', 'job_posted', job.id + ' ' + job.target + ' [' + resolved.source + '] ' + (job.title || job.file || ''));

      // Verifikasi pasca-posting (#6): cek balik video benar-benar ada, privacy & judul sesuai
      try {
        const ver = await verifyPostedJob(job);
        job.verification = ver;
        saveJob(job);
        if (!ver.ok) {
          const issueTxt = (ver.issues || []).join('; ');
          console.error('[verify] penyimpangan pasca-posting', job.id, issueTxt);
          logActivity('system', 'job_verify_mismatch', job.id + ' ' + job.target + ' — ' + issueTxt.slice(0, 200));
          const to = new Set(['yogi']);
          if (job.created_by) to.add(job.created_by);
          for (const t of to) {
            addMessage({
              to: t,
              type: 'announcement',
              subject: 'Verifikasi pasca-posting MENYIMPANG: ' + (job.title || job.file || job.id),
              body: 'Job ' + job.id + ' (' + job.target + ') sudah terposting, tapi hasil verifikasi menyimpang:\n- ' + (ver.issues || []).join('\n- ') + '\nURL: ' + (result.url || '-'),
            }, 'system');
          }
          notifyTelegramAsync('🚨 [KontenHub] Penyimpangan Pasca-Posting\nJob: ' + job.id + ' (' + job.target + ')\nJudul: ' + (job.title || job.file || '-') + '\nMasalah:\n- ' + (ver.issues || []).join('\n- ') + '\nURL: ' + (result.url || '-'));
        } else {
          const thumbNote = job.thumbnail
            ? (result.thumbnail_uploaded ? '\nThumbnail: ✓ terpasang' : (result.thumbnail_error ? '\nThumbnail: ⚠️ ' + result.thumbnail_error : ''))
            : '';
          notifyTelegramAsync('✅ [KontenHub] Berhasil Tayang & Terverifikasi\nTarget: ' + job.target + '\nJudul: ' + (job.title || job.file || '-') + thumbNote + '\nURL: ' + (result.url || '-'));
        }
      } catch (ve) {
        console.error('[verify] error verifikasi:', String((ve && ve.message) || ve));
      }
      return job;
    } catch (e) {
      const errMsg = String((e && e.message) || e);
      const retries = job.retry_count || 0;
      // Auto-retry ringan untuk error jaringan sementara (hanya saat dijalankan worker atau jika diizinkan)
      if (!opts.noAutoRetry && isTransientError(errMsg) && retries < MAX_AUTO_RETRIES) {
        job.retry_count = retries + 1;
        const waitMin = job.retry_count * 2; // 2 menit, lalu 4 menit
        job.status = 'queued';
        job.retry_after = new Date(Date.now() + waitMin * 60 * 1000).toISOString();
        job.last_error = errMsg.slice(0, 300);
        delete job.posted_at;
        saveJob(job);
        console.error('[job] error jaringan sementara, auto-retry #' + job.retry_count + ' dalam ' + waitMin + ' mnt:', job.id, errMsg.slice(0, 200));
        logActivity('system', 'job_auto_retry', job.id + ' retry #' + job.retry_count + ' (' + waitMin + 'm) — ' + errMsg.slice(0, 160));
        return job;
      }

      console.error('[job] gagal', job.id, job.target, errMsg.slice(0, 300));
      job.status = 'failed';
      delete job.posted_at;
      delete job.retry_after;
      job.result = { error: errMsg };
      saveJob(job);
      try {
        logActivity('system', 'job_failed', job.id + ' ' + job.target + ' ' + (job.title || job.file || '') + ' — ' + errMsg.slice(0, 200));
        const to = new Set(['yogi']);
        if (job.created_by) to.add(job.created_by);
        for (const t of to) {
          addMessage({
            to: t,
            type: 'announcement',
            subject: 'Job posting GAGAL: ' + (job.title || job.file || job.id),
            body: 'Job ' + job.id + ' (' + job.target + ', ' + (job.title || job.file || '') + ') gagal diposting.\nError: ' + errMsg.slice(0, 300) + '\nBuka Jadwal → Antrean untuk mengulang / mengedit job ini.',
          }, 'system');
        }
        notifyTelegramAsync('⚠️ [KontenHub] Job GAGAL\nID: ' + job.id + '\nTarget: ' + job.target + '\nJudul: ' + (job.title || job.file || '-') + '\nError: ' + errMsg.slice(0, 250));
      } catch (e2) {
        console.error('[job] gagal kirim notifikasi error:', String(e2 && e2.message || e2));
      }
      return job;
    } finally {
      if (resolved && typeof resolved.cleanup === 'function') {
        try { resolved.cleanup(); } catch (ce) {}
      }
    }
  } finally {
    EXECUTING.delete(job.id);
  }
}

function recoverStuckJobs() {
  let recovered = 0;
  try {
    for (const job of listJobs()) {
      if (job.status === 'posting' && !EXECUTING.has(job.id)) {
        job.status = 'failed';
        delete job.posted_at;
        job.result = { error: 'terputus saat server restart — silakan ulangi dari Antrean' };
        try {
          saveJob(job);
          logActivity('system', 'job_recovered', job.id + ' status posting di-reset ke failed saat startup');
          recovered++;
        } catch (e) {
          console.error('[worker] gagal recover job', job.id, String(e && e.message || e));
        }
      }
    }
    if (recovered > 0) console.error('[worker] recovery startup: ' + recovered + ' job stuck di-reset ke failed');
  } catch (e) {
    console.error('[worker] recoverStuckJobs error:', String(e && e.message || e));
  }
  return recovered;
}

function maybeRunMorningBrief() {
  if (BRIEF_RUNNING) return;
  try {
    const sched = getAiScheduleConfig();
    if (!sched.morning_brief_enabled) return;
    const today = todayWibStr();
    if (sched.last_morning_brief_date === today) return;
    const m = /^(\d{2}):(\d{2})$/.exec(String(sched.morning_brief_time || '07:00'));
    const targetMins = m ? (parseInt(m[1], 10) * 60 + parseInt(m[2], 10)) : (7 * 60);
    if (wibTimeMinutesNow() < targetMins) return;
    // Cooldown 15 menit bila sebelumnya gagal agar tidak spam OmniRoute
    if (Date.now() - LAST_BRIEF_ATTEMPT_MS < 15 * 60 * 1000) return;
    BRIEF_RUNNING = true;
    LAST_BRIEF_ATTEMPT_MS = Date.now();
    runDailyMorningBrief('ai', {
      channel: sched.morning_brief_channel || 'umum',
      include_research: sched.include_research !== false,
      post_to_channel: true,
      notify_telegram: true,
      mark_scheduled: true,
    }).catch(err => {
      console.error('[worker] scheduled morning brief error:', String((err && err.message) || err));
    }).finally(() => {
      BRIEF_RUNNING = false;
    });
  } catch (e) {
    console.error('[worker] maybeRunMorningBrief error:', String((e && e.message) || e));
  }
}

function maybeCheckTokenExpiryAlert() {
  try {
    const today = todayWibStr();
    if (LAST_TOKEN_WARN_DATE === today) return;
    LAST_TOKEN_WARN_DATE = today;
    getTokenHealthReport(false).then(rep => {
      const expiring = (rep.items || []).filter(i => (i.platform === 'youtube' || i.platform === 'blogger') && (i.status === 'warning' || i.status === 'expired'));
      if (expiring.length) {
        const lines = expiring.map(i => '- ' + i.name + ' (' + i.id + '): ' + i.message).join('\n');
        notifyTelegramAsync('🔑 [KontenHub] Peringatan Kesehatan Token Google (YT / Blogger)\n' + lines + '\nBuka Pengaturan → Monitor Kesehatan Token untuk Re-auth 1-klik.');
      }
    }).catch(() => {});
  } catch (e) {}
}

function maybeArchiveOldJobs() {
  try {
    const today = todayWibStr();
    if (LAST_ARCHIVE_DATE === today) return;
    LAST_ARCHIVE_DATE = today;
    const out = archiveOldPostedJobs(45);
    if (out.archived_count > 0) {
      logActivity('system', 'queue_auto_archived', out.archived_count + ' job posted (>45 hari) diarsipkan otomatis');
    }
  } catch (e) {}
}

async function workerTick() {
  maybeRunMorningBrief();
  maybeCheckTokenExpiryAlert();
  maybeArchiveOldJobs();
  if (WORKER_BUSY) return;
  try {
    const now = Date.now();
    // Hanya status 'queued' yang dieksekusi worker ('draft' & 'pending_approval' tidak pernah diposting otomatis)
    const due = listJobs().filter(j => {
      if (j.status !== 'queued') return false;
      if (j.retry_after) {
        const rt = new Date(j.retry_after).getTime();
        if (!isNaN(rt) && rt > now) return false;
      }
      if (!j.scheduled_at) return true;
      const ts = new Date(j.scheduled_at).getTime();
      return !isNaN(ts) && ts <= now;
    });
    if (!due.length) return;
    due.sort((a, b) => (a.scheduled_at || a.created_at || '').localeCompare(b.scheduled_at || b.created_at || ''));
    WORKER_BUSY = true;
    try {
      await executeJob(due[0]);
    } finally {
      WORKER_BUSY = false;
    }
  } catch (e) {
    console.error('[worker] tick error:', String(e && e.message || e));
  }
}

function startWorker(intervalMs) {
  recoverStuckJobs();
  const timer = setInterval(workerTick, intervalMs || 60000);
  timer.unref();
  return timer;
}

module.exports = {
  EXECUTING,
  MAX_AUTO_RETRIES,
  isTransientError,
  executeJob,
  recoverStuckJobs,
  workerTick,
  startWorker,
};
