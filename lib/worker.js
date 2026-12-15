// Queue worker: Pre-upload scheduled publishing (YouTube & Blogger), post-publish verification,
// JIT fallback, FIFO execution, transient network auto-retry with backoff, DM alert to jkowi on failure,
// double-post protection, daily auto-archive, and startup recovery (zero npm dependencies).
'use strict';

const fs = require('fs');
const { CFG, todayWibStr, wibTimeMinutesNow } = require('./config');
const {
  listJobs, getJob, saveJob, getDestination, logActivity, addMessage, getAiScheduleConfig, archiveOldPostedJobs,
  checkYouTubeJobGate,
} = require('./store');
const {
  postToFacebook, postToYouTube, verifyYouTubePost, verifyPostedJob,
  notifyTelegramAsync, triggerAgentWebhookAsync, getTokenHealthReport,
} = require('./integrations');
const { postToBlogger, verifyBloggerPost } = require('./blogger');
const { resolveVideoWithFallback } = require('./drive-fallback');
const { runDailyMorningBrief } = require('./ai-tools');
const { canPreuploadYouTube } = require('./yt-quota');
const { setPostApproveHook } = require('./telegram-bot');

let WORKER_BUSY = false;
let BRIEF_RUNNING = false;
let LAST_BRIEF_ATTEMPT_MS = 0;
let LAST_TOKEN_WARN_DATE = null;
let LAST_ARCHIVE_DATE = null;
const EXECUTING = new Set(); // id job yang sedang dieksekusi / pre-upload (cegah dobel-posting)

const MAX_AUTO_RETRIES = 4;
const RETRY_BACKOFF_MINS = [1, 3, 6, 12];
const MAX_PREUPLOAD_RETRIES = 3;
const PREUPLOAD_BACKOFF_MINS = [2, 5, 10];
const PREUPLOAD_MIN_LEAD_MS = 3 * 60 * 1000; // minimal 3 menit sebelum jadwal agar layak pre-upload
const PREUPLOAD_FALLBACK_WINDOW_MS = 10 * 60 * 1000; // jika <10 menit jelang tayang & gagal -> fallback JIT
const TRANSIENT_RE = /timeout|aborted|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_|socket hang up|fetch failed|network|HTTP 5\d\d|HTTP 429/i;

function isTransientError(msg) {
  return TRANSIENT_RE.test(String(msg || ''));
}

function getPostPublishVerifyDelayMs() {
  const n = parseInt(CFG.POST_PUBLISH_VERIFY_DELAY_MS || process.env.POST_PUBLISH_VERIFY_DELAY_MS || String(2 * 60 * 1000), 10);
  return isNaN(n) || n < 0 ? (2 * 60 * 1000) : n;
}

function getPostPublishGraceMs() {
  const n = parseInt(CFG.POST_PUBLISH_GRACE_MS || process.env.POST_PUBLISH_GRACE_MS || String(20 * 60 * 1000), 10);
  return isNaN(n) || n < 0 ? (20 * 60 * 1000) : n;
}

function notifyJkowiIssue(job, subject, body, tgMessage, webhookEvent) {
  try {
    const to = new Set(['yogi', 'jkowi']);
    if (job && job.created_by) to.add(job.created_by);
    for (const recipient of to) {
      addMessage({
        to: recipient,
        type: 'announcement',
        subject,
        body,
      }, 'system');
    }
    triggerAgentWebhookAsync('jkowi', webhookEvent || 'job_alert', {
      from: 'system',
      summary: subject,
      data: { job_id: job && job.id, target: job && job.target, status: job && job.status },
    });
    if (tgMessage) notifyTelegramAsync(tgMessage);
  } catch (e) {
    console.error('[worker] gagal kirim notifikasi jkowi:', String((e && e.message) || e));
  }
}

// Cek apakah job layak di-pre-upload ke platform (hanya queued + preupload_enabled + YT/Blogger + jadwal masa depan)
function isEligibleForPreupload(job, nowMs) {
  if (!job || !job.id) return false;
  if (job.status !== 'queued') return false;
  if (job.dry_run) return false;
  if (job.preupload_fallback_jit) return false;
  if (!job.scheduled_at) return false;
  const now = nowMs || Date.now();
  const schedMs = new Date(job.scheduled_at).getTime();
  if (isNaN(schedMs) || (schedMs - now) < PREUPLOAD_MIN_LEAD_MS) return false;
  if (job.preupload_retry_after) {
    const rt = new Date(job.preupload_retry_after).getTime();
    if (!isNaN(rt) && rt > now) return false;
  }
  const dest = getDestination(job.target);
  if (!dest || dest.preupload_enabled !== true) return false;
  // Facebook = FASE 2, jangan pre-upload sekarang
  if (dest.platform !== 'youtube' && dest.platform !== 'blogger') return false;
  return true;
}

// Pre-upload job yang sudah di-approve (queued -> uploading -> scheduled_on_platform)
async function preuploadJob(job, opts) {
  opts = opts || {};
  if (!job || !job.id) throw new Error('job tidak valid');
  if (EXECUTING.has(job.id)) return job;
  const dest = getDestination(job.target);
  if (!dest || dest.preupload_enabled !== true || (dest.platform !== 'youtube' && dest.platform !== 'blogger')) {
    return job;
  }
  if (job.status !== 'queued') return job;

  // Gerbang keras juga di worker: job lama yang lolos sebelum gerbang ada tidak boleh ter-upload.
  if (dest.platform === 'youtube') {
    const gateErr = checkYouTubeJobGate(job, dest, { requireThumbnail: true });
    if (gateErr) {
      const changed = job.preupload_error !== gateErr;
      job.preupload_error = gateErr.slice(0, 300);
      job.preupload_retry_after = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      saveJob(job);
      logActivity('system', 'preupload_gate_blocked', job.id + ' ' + job.target + ' — ' + gateErr.slice(0, 180));
      if (changed) {
        notifyJkowiIssue(
          job,
          'Pre-upload ditahan gerbang YouTube: ' + (job.title || job.file || job.id),
          'Job ' + job.id + ' (' + job.target + ') tidak di-pre-upload karena melanggar gerbang:\n' + gateErr +
          '\n\nJob tetap queued dan dicek lagi berkala setelah diperbaiki.',
          '⚠️ [KontenHub] Pre-upload Ditahan Gerbang\nJob: ' + job.id + ' (' + job.target + ')\n' + gateErr.slice(0, 250),
          'preupload_gate_blocked'
        );
      }
      return job;
    }
  }

  // Cek kuota YouTube sebelum mulai upload agar tidak mengorbankan upload lain hari itu
  if (dest.platform === 'youtube') {
    const qCheck = canPreuploadYouTube(!!job.thumbnail);
    if (!qCheck.allowed) {
      job.preupload_deferred_reason = qCheck.reason;
      job.preupload_retry_after = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      saveJob(job);
      logActivity('system', 'preupload_deferred_quota', job.id + ' ' + job.target + ' — ' + qCheck.reason.slice(0, 180));
      return job;
    }
  }

  EXECUTING.add(job.id);
  let resolved = null;
  try {
    job.status = 'uploading';
    delete job.preupload_deferred_reason;
    delete job.preupload_retry_after;
    saveJob(job);
    logActivity('system', 'job_preupload_start', job.id + ' ' + job.target + ' -> ' + (job.title || job.file || ''));

    let result;
    if (dest.platform === 'youtube') {
      resolved = await resolveVideoWithFallback(job.file);
      const fileAbs = resolved.fileAbs;
      job.file_source = resolved.source;
      if (resolved.drive_file_id) job.drive_file_id = resolved.drive_file_id;
      result = await postToYouTube(job, fileAbs, { preupload: true, publishAt: job.scheduled_at });
      result = Object.assign({}, result, {
        file_source: resolved.source,
        drive_file_id: resolved.drive_file_id || undefined,
      });
    } else if (dest.platform === 'blogger') {
      if (!job.content || !String(job.content).trim()) throw new Error('konten artikel (content) kosong');
      result = await postToBlogger(job);
      result = Object.assign({}, result, {
        publish_at: result.publish_date || job.scheduled_at,
        scheduled_on_platform: !job.is_draft,
      });
    }

    job.status = 'scheduled_on_platform';
    job.platform_post_id = result.post_id || '';
    job.publish_at = result.publish_at || result.publish_date || job.scheduled_at;
    job.preuploaded_at = new Date().toISOString();
    job.synced_thumbnail = job.thumbnail || null;
    job.result = result;
    delete job.preupload_error;
    delete job.preupload_retry_after;
    delete job.last_error;
    saveJob(job);

    logActivity('system', 'job_scheduled_on_platform', job.id + ' ' + job.target + ' id=' + (result.post_id || '-') + ' publish_at=' + (job.publish_at || '-'));
    notifyTelegramAsync('⏳ [KontenHub] Ter-upload & Terjadwal di Platform\nTarget: ' + job.target + '\nJudul: ' + (job.title || job.file || '-') + '\nID Platform: ' + (result.post_id || '-') + '\nTayang otomatis: ' + (job.publish_at_wib || job.publish_at || '-') + '\nURL: ' + (result.url || '-'));
    return job;
  } catch (e) {
    const errMsg = String((e && e.message) || e);
    const tries = (job.preupload_retries || 0) + 1;
    job.preupload_retries = tries;
    job.preupload_error = errMsg.slice(0, 300);
    const schedMs = job.scheduled_at ? new Date(job.scheduled_at).getTime() : 0;
    const msLeft = schedMs ? (schedMs - Date.now()) : 0;
    const shouldFallback = opts.forceFallback || tries >= MAX_PREUPLOAD_RETRIES || msLeft <= PREUPLOAD_FALLBACK_WINDOW_MS;

    job.status = 'queued';
    if (shouldFallback) {
      job.preupload_fallback_jit = true;
      delete job.preupload_retry_after;
      saveJob(job);
      logActivity('system', 'preupload_fallback_jit', job.id + ' ' + job.target + ' (percobaan ' + tries + ') — ' + errMsg.slice(0, 180));
      notifyJkowiIssue(
        job,
        'Pre-upload gagal, fallback ke upload just-in-time: ' + (job.title || job.file || job.id),
        'Pre-upload untuk job ' + job.id + ' (' + job.target + ') gagal ' + tries + 'x.\nError terakhir: ' + errMsg.slice(0, 300) +
        '\n\nFallback aktif: job tetap antre (queued) dan akan di-upload just-in-time saat jam jadwal ' + (job.scheduled_at_wib || job.scheduled_at || '-') + '.',
        '⚠️ [KontenHub] Pre-upload Gagal -> Fallback Just-In-Time\nJob: ' + job.id + ' (' + job.target + ')\nJudul: ' + (job.title || job.file || '-') + '\nError: ' + errMsg.slice(0, 220) + '\nJob tetap akan dicoba upload tepat di jam jadwal.',
        'preupload_fallback'
      );
    } else {
      const waitMin = PREUPLOAD_BACKOFF_MINS[Math.min(tries - 1, PREUPLOAD_BACKOFF_MINS.length - 1)] || 5;
      job.preupload_retry_after = new Date(Date.now() + waitMin * 60 * 1000).toISOString();
      saveJob(job);
      logActivity('system', 'preupload_retry_scheduled', job.id + ' percobaan #' + tries + ' (coba lagi ' + waitMin + 'm) — ' + errMsg.slice(0, 160));
    }
    return job;
  } finally {
    if (resolved && typeof resolved.cleanup === 'function') {
      try { resolved.cleanup(); } catch (ce) {}
    }
    EXECUTING.delete(job.id);
  }
}

// Trigger pre-upload segera setelah approval (non-blocking)
function triggerPreuploadAsync(jobOrId) {
  const id = typeof jobOrId === 'string' ? jobOrId : (jobOrId && jobOrId.id);
  if (!id) return false;
  const fresh = getJob(id);
  if (!fresh || !isEligibleForPreupload(fresh)) return false;
  setImmediate(() => {
    const latest = getJob(id);
    if (!latest || !isEligibleForPreupload(latest) || EXECUTING.has(id)) return;
    preuploadJob(latest).catch(err => {
      console.error('[preupload] async error:', id, String((err && err.message) || err));
    });
  });
  return true;
}

// Daftarkan hook agar approval via Dashboard maupun Telegram langsung memicu pre-upload
setPostApproveHook((job) => {
  triggerPreuploadAsync(job);
});

// Verifikasi pasca-tayang untuk job 'scheduled_on_platform' beberapa menit setelah publish_at
async function verifyScheduledPlatformJob(job, opts) {
  opts = opts || {};
  if (!job || job.status !== 'scheduled_on_platform') return job;
  if (EXECUTING.has(job.id)) return job;
  EXECUTING.add(job.id);
  try {
    const dest = getDestination(job.target);
    const pubAtIso = job.publish_at || job.scheduled_at;
    const pubMs = pubAtIso ? new Date(pubAtIso).getTime() : 0;
    const elapsedMs = pubMs ? (Date.now() - pubMs) : 0;
    const graceMs = opts.graceMs != null ? opts.graceMs : getPostPublishGraceMs();

    let ver;
    if (dest && dest.platform === 'youtube') {
      const vidId = (job.result && job.result.post_id) || job.platform_post_id || '';
      const expectJob = Object.assign({}, job, { privacyStatus: job.privacyStatus || dest.privacy_default || 'public' });
      ver = await verifyYouTubePost(vidId, job.target, expectJob);
    } else if (dest && dest.platform === 'blogger') {
      ver = await verifyBloggerPost(job, { expectPublic: true });
    } else {
      return job;
    }

    job.verification = ver;
    job.verify_attempts = (job.verify_attempts || 0) + 1;

    if (ver.ok) {
      job.status = 'posted';
      job.posted_at = pubAtIso || new Date().toISOString();
      if (job.result) {
        job.result.scheduled_on_platform = false;
        if (dest && dest.platform === 'youtube') job.result.privacyStatus = job.privacyStatus || dest.privacy_default || 'public';
      }
      saveJob(job);
      logActivity('system', 'job_scheduled_published', job.id + ' ' + job.target + ' tayang publik terverifikasi');
      notifyTelegramAsync('✅ [KontenHub] Jadwal Platform Tayang & Terverifikasi\nTarget: ' + job.target + '\nJudul: ' + (job.title || job.file || '-') + '\nURL: ' + ((job.result && job.result.url) || '-'));
      return job;
    }

    // Jika masih processing / belum lewat masa tunggu grace & bukan hard failure -> tunggu tick berikutnya
    if (!opts.forceFinal && !ver.hard_failure && (ver.pending_processing || elapsedMs < graceMs)) {
      saveJob(job);
      logActivity('system', 'job_verify_pending', job.id + ' ' + job.target + ' percobaan #' + job.verify_attempts + ' — ' + (ver.issues || []).join('; ').slice(0, 160));
      return job;
    }

    // Gagal / nyangkut (processing gagal, klaim copyright, tetap private lewat jam tayang) -> peringatan ke jkowi!
    job.status = 'posted_unverified';
    saveJob(job);
    const issueTxt = (ver.issues || ['konten tidak tampil publik setelah jam jadwal']).join('\n- ');
    logActivity('system', 'job_scheduled_verify_failed', job.id + ' ' + job.target + ' — ' + issueTxt.slice(0, 200));
    notifyJkowiIssue(
      job,
      'Verifikasi tayang terjadwal GAGAL/NYANGKUT: ' + (job.title || job.file || job.id),
      'Job terjadwal ' + job.id + ' (' + job.target + ') sudah melewati jam tayang (' + (job.publish_at_wib || pubAtIso || '-') + '), tetapi gagal verifikasi publik:\n- ' + issueTxt +
      '\nID Platform: ' + ((job.result && job.result.post_id) || job.platform_post_id || '-') +
      '\nURL: ' + ((job.result && job.result.url) || '-'),
      '🚨 [KontenHub] Jadwal Platform Gagal/Nyangkut\nJob: ' + job.id + ' (' + job.target + ')\nJudul: ' + (job.title || job.file || '-') + '\nMasalah:\n- ' + issueTxt + '\nURL: ' + ((job.result && job.result.url) || '-'),
      'scheduled_verify_failed'
    );
    return job;
  } finally {
    EXECUTING.delete(job.id);
  }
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

      // Pertahanan terakhir sebelum upload JIT/post langsung, termasuk job lama pra-gerbang.
      if (dest && dest.platform === 'youtube' && !job.dry_run) {
        const gateErr = checkYouTubeJobGate(job, dest, { requireThumbnail: true });
        if (gateErr) throw new Error(gateErr);
      }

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

        const ver = await verifyBloggerPost(job);
        job.verification = ver;
        if (!ver.ok) {
          job.status = 'posted_unverified';
          saveJob(job);
          const issueTxt = (ver.issues || []).join('; ');
          console.error('[verify] artikel Blogger posted_unverified:', job.id, issueTxt);
          logActivity('system', 'job_posted_unverified', job.id + ' ' + job.target + ' — ' + issueTxt.slice(0, 200));
          notifyJkowiIssue(
            job,
            'Artikel Blogger posted_unverified: ' + (job.title || job.id),
            'Artikel ' + job.id + ' (' + job.target + ') terkirim ke Blogger API, tapi verifikasi URL GAGAL:\n- ' + (ver.issues || []).join('\n- ') + '\nURL: ' + (bResult.url || '-'),
            '🚨 [KontenHub] Artikel Blogger posted_unverified\nJob: ' + job.id + ' (' + job.target + ')\nJudul: ' + (job.title || '-') + '\nMasalah:\n- ' + (ver.issues || []).join('\n- ') + '\nURL: ' + (bResult.url || '-'),
            'job_verify_failed'
          );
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

      // Verifikasi pasca-posting: cek balik video benar-benar ada, privacy & judul sesuai
      try {
        const ver = await verifyPostedJob(job);
        job.verification = ver;
        saveJob(job);
        if (!ver.ok) {
          const issueTxt = (ver.issues || []).join('; ');
          console.error('[verify] penyimpangan pasca-posting', job.id, issueTxt);
          logActivity('system', 'job_verify_mismatch', job.id + ' ' + job.target + ' — ' + issueTxt.slice(0, 200));
          notifyJkowiIssue(
            job,
            'Verifikasi pasca-posting MENYIMPANG: ' + (job.title || job.file || job.id),
            'Job ' + job.id + ' (' + job.target + ') sudah terposting, tapi hasil verifikasi menyimpang:\n- ' + (ver.issues || []).join('\n- ') + '\nURL: ' + (result.url || '-'),
            '🚨 [KontenHub] Penyimpangan Pasca-Posting\nJob: ' + job.id + ' (' + job.target + ')\nJudul: ' + (job.title || job.file || '-') + '\nMasalah:\n- ' + (ver.issues || []).join('\n- ') + '\nURL: ' + (result.url || '-'),
            'job_verify_failed'
          );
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
      const maxRetries = typeof opts.maxRetries === 'number' ? opts.maxRetries : MAX_AUTO_RETRIES;
      // Auto-retry dengan backoff bertingkat untuk error jaringan sementara (fetch failed, ECONNRESET, timeout, 5xx)
      if (!opts.noAutoRetry && isTransientError(errMsg) && retries < maxRetries) {
        job.retry_count = retries + 1;
        const waitMin = RETRY_BACKOFF_MINS[Math.min(job.retry_count - 1, RETRY_BACKOFF_MINS.length - 1)] || (job.retry_count * 2);
        const waitMs = typeof opts.retryBackoffMs === 'number' ? opts.retryBackoffMs : (waitMin * 60 * 1000);
        job.status = 'queued';
        job.retry_after = new Date(Date.now() + waitMs).toISOString();
        job.last_error = errMsg.slice(0, 300);
        delete job.posted_at;
        saveJob(job);
        console.error('[job] error jaringan sementara, auto-retry #' + job.retry_count + '/' + maxRetries + ' dalam ' + waitMin + ' mnt:', job.id, errMsg.slice(0, 200));
        logActivity('system', 'job_auto_retry', job.id + ' retry #' + job.retry_count + '/' + maxRetries + ' (' + waitMin + 'm) — ' + errMsg.slice(0, 160));
        return job;
      }

      console.error('[job] gagal', job.id, job.target, errMsg.slice(0, 300));
      job.status = 'failed';
      delete job.posted_at;
      delete job.retry_after;
      job.result = { error: errMsg };
      saveJob(job);
      logActivity('system', 'job_failed', job.id + ' ' + job.target + ' ' + (job.title || job.file || '') + ' — ' + errMsg.slice(0, 200));
      // Wajib kirim DM notifikasi ke jkowi (plus yogi & pembuat job) lewat office messages saat job akhirnya failed!
      notifyJkowiIssue(
        job,
        'Job posting GAGAL: ' + (job.title || job.file || job.id) + ' (' + job.target + ')',
        'Job: ' + job.id + '\nDestinasi: ' + job.target + '\nJudul/File: ' + (job.title || job.file || '-') +
        (job.retry_count ? ('\nPercobaan auto-retry: ' + job.retry_count + 'x') : '') +
        '\nError: ' + errMsg.slice(0, 400) + '\n\nBuka Jadwal → Antrean untuk memeriksa atau mengulang job ini.',
        '⚠️ [KontenHub] Job GAGAL\nID: ' + job.id + '\nTarget: ' + job.target + '\nJudul: ' + (job.title || job.file || '-') + '\nError: ' + errMsg.slice(0, 250),
        'job_failed'
      );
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
      } else if (job.status === 'uploading' && !EXECUTING.has(job.id)) {
        job.status = 'queued';
        job.preupload_error = 'pre-upload terputus saat server restart — akan dicoba ulang / fallback JIT';
        try {
          saveJob(job);
          logActivity('system', 'job_uploading_recovered', job.id + ' status uploading dikembalikan ke queued saat startup');
          recovered++;
        } catch (e) {
          console.error('[worker] gagal recover uploading job', job.id, String(e && e.message || e));
        }
      }
    }
    if (recovered > 0) console.error('[worker] recovery startup: ' + recovered + ' job stuck dipulihkan');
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
    getTokenHealthReport(true).then(rep => {
      const expiring = (rep.items || []).filter(i => (i.platform === 'youtube' || i.platform === 'blogger' || i.platform === 'facebook') && (i.status === 'warning' || i.status === 'expired'));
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
    const allJobs = listJobs();

    // 1) Verifikasi pasca-tayang untuk job 'scheduled_on_platform' yang sudah melewati jam tayang + delay verifikasi
    const verifyDelay = getPostPublishVerifyDelayMs();
    const dueVerify = allJobs.filter(j => {
      if (j.status !== 'scheduled_on_platform') return false;
      const pubIso = j.publish_at || j.scheduled_at;
      if (!pubIso) return false;
      const pubMs = new Date(pubIso).getTime();
      return !isNaN(pubMs) && now >= (pubMs + verifyDelay);
    });
    if (dueVerify.length) {
      WORKER_BUSY = true;
      try {
        for (const vj of dueVerify) {
          await verifyScheduledPlatformJob(vj);
        }
      } finally {
        WORKER_BUSY = false;
      }
    }

    // 2) Eksekusi JIT untuk job 'queued' yang sudah masuk jam tayang (prioritas lebih tinggi dari pre-upload!)
    const dueJit = listJobs().filter(j => {
      if (j.status !== 'queued') return false;
      if (j.retry_after) {
        const rt = new Date(j.retry_after).getTime();
        if (!isNaN(rt) && rt > now) return false;
      }
      if (!j.scheduled_at) return true;
      const ts = new Date(j.scheduled_at).getTime();
      return !isNaN(ts) && ts <= now;
    });
    if (dueJit.length) {
      dueJit.sort((a, b) => (a.scheduled_at || a.created_at || '').localeCompare(b.scheduled_at || b.created_at || ''));
      WORKER_BUSY = true;
      try {
        await executeJob(dueJit[0]);
      } finally {
        WORKER_BUSY = false;
      }
      return;
    }

    // 3) Pre-upload untuk job 'queued' terjadwal pada destinasi yang mengaktifkan preupload_enabled (YT/Blogger)
    const preCandidates = listJobs().filter(j => isEligibleForPreupload(j, now));
    if (preCandidates.length) {
      preCandidates.sort((a, b) => (a.scheduled_at || '').localeCompare(b.scheduled_at || ''));
      WORKER_BUSY = true;
      try {
        await preuploadJob(preCandidates[0]);
      } finally {
        WORKER_BUSY = false;
      }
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
  MAX_PREUPLOAD_RETRIES,
  isTransientError,
  isEligibleForPreupload,
  preuploadJob,
  triggerPreuploadAsync,
  verifyScheduledPlatformJob,
  executeJob,
  recoverStuckJobs,
  workerTick,
  startWorker,
};
