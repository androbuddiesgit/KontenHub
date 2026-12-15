// Telegram interactive approval poller & shared approve/revision actions
// Keamanan: hanya callback/perintah dari TELEGRAM_CHAT_ID (Yogi) yang diproses.
'use strict';

const { CFG } = require('./config');
const { getJob, saveJob, addMessage, logActivity, getDestination, checkYouTubeJobGate } = require('./store');
const { telegramApiCall, triggerAgentWebhookAsync, notifyTelegramAsync } = require('./integrations');

let POST_APPROVE_HOOK = null;
function setPostApproveHook(fn) {
  POST_APPROVE_HOOK = typeof fn === 'function' ? fn : null;
}

function approveJobAction(job, actor, via) {
  if (!job) throw Object.assign(new Error('job tidak ditemukan'), { status: 404 });
  if (!['pending_approval', 'draft'].includes(job.status)) {
    throw Object.assign(new Error('job berstatus ' + job.status + ' tidak butuh approval'), { status: 409 });
  }
  // Gerbang keras YouTube: vertikal maks 170 detik + thumbnail hook wajib (aturan user 14+16 Des 2026)
  const gateErr = checkYouTubeJobGate(job, getDestination(job.target), { requireThumbnail: true });
  if (gateErr) throw Object.assign(new Error(gateErr), { status: 400 });
  job.status = 'queued';
  job.approved_by = actor;
  job.approved_at = new Date().toISOString();
  if (via) job.approved_via = via;
  delete job.review_note;
  saveJob(job);
  if (job.created_by && job.created_by !== actor) {
    addMessage({
      to: job.created_by,
      type: 'approval',
      subject: 'Job disetujui: ' + (job.title || job.file),
      body: 'Job ' + job.id + ' (' + job.target + ') telah disetujui oleh ' + actor + (via ? ' via ' + via : '') + ' dan masuk antrean tayang.',
    }, actor);
    triggerAgentWebhookAsync(job.created_by, 'job_approved', {
      from: actor,
      summary: 'Job disetujui oleh ' + actor + ': ' + (job.title || job.file),
      data: { job_id: job.id, target: job.target, approved_by: actor },
    });
  }
  if (actor !== 'yogi' && via !== 'telegram') {
    notifyTelegramAsync('✅ [KontenHub] Job Disetujui oleh ' + actor + '\nJob: ' + job.id + ' (' + job.target + ')\nJudul: ' + (job.title || job.file || '-') + '\nStatus: Masuk antrean tayang.');
  }
  logActivity(actor, 'job_approved', job.id + (via ? ' (via ' + via + ')' : ''));
  if (POST_APPROVE_HOOK) {
    try { POST_APPROVE_HOOK(job); } catch (e) {}
  }
  return job;
}

function requestJobRevisionAction(job, actor, note, via) {
  if (!job) throw Object.assign(new Error('job tidak ditemukan'), { status: 404 });
  if (!['pending_approval', 'queued', 'draft'].includes(job.status)) {
    throw Object.assign(new Error('job berstatus ' + job.status + ' tidak bisa diminta revisi'), { status: 409 });
  }
  const cleanNote = String(note || '').trim() || ('Perlu revisi sebelum tayang' + (via ? ' (via ' + via + ')' : '') + '.');
  job.status = 'draft';
  job.review_note = cleanNote;
  job.reviewed_by = actor;
  job.reviewed_at = new Date().toISOString();
  saveJob(job);
  if (job.created_by && job.created_by !== actor) {
    addMessage({
      to: job.created_by,
      type: 'approval',
      subject: 'Revisi diminta: ' + (job.title || job.file),
      body: actor + ' meminta revisi untuk job ' + job.id + ' (' + job.target + ').\nCatatan: ' + cleanNote,
    }, actor);
    triggerAgentWebhookAsync(job.created_by, 'job_revision', {
      from: actor,
      summary: 'Revisi diminta oleh ' + actor + ' untuk ' + (job.title || job.file) + ': ' + cleanNote,
      data: { job_id: job.id, target: job.target, note: cleanNote, reviewed_by: actor },
    });
  }
  if (via !== 'telegram') {
    notifyTelegramAsync('✏️ [KontenHub] Revisi Diminta oleh ' + actor + '\nJob: ' + job.id + ' (' + (job.title || job.file) + ')\nCatatan: ' + cleanNote);
  }
  logActivity(actor, 'job_revision_requested', job.id + (via ? ' (via ' + via + ')' : '') + ' — ' + cleanNote.slice(0, 120));
  return job;
}

function unapproveJobAction(job, actor, note, via) {
  if (!job) throw Object.assign(new Error('job tidak ditemukan'), { status: 404 });
  if (job.status !== 'queued') {
    throw Object.assign(new Error('hanya job berstatus queued yang bisa di-unapprove (status saat ini: ' + job.status + ')'), { status: 409 });
  }
  const cleanNote = String(note || '').trim();
  job.status = 'pending_approval';
  job.unapproved_by = actor;
  job.unapproved_at = new Date().toISOString();
  if (cleanNote) job.unapprove_note = cleanNote;
  else delete job.unapprove_note;
  saveJob(job);
  if (job.created_by && job.created_by !== actor) {
    addMessage({
      to: job.created_by,
      type: 'approval',
      subject: 'Job dikembalikan ke Pending Approval: ' + (job.title || job.file),
      body: actor + ' membatalkan persetujuan (unapprove) job ' + job.id + ' (' + job.target + '). Status kembali ke pending_approval.' + (cleanNote ? '\nCatatan: ' + cleanNote : ''),
    }, actor);
    triggerAgentWebhookAsync(job.created_by, 'job_unapproved', {
      from: actor,
      summary: 'Job di-unapprove oleh ' + actor + ': ' + (job.title || job.file),
      data: { job_id: job.id, target: job.target, unapproved_by: actor, note: cleanNote },
    });
  }
  if (via !== 'telegram') {
    notifyTelegramAsync('↩️ [KontenHub] Job Di-unapprove oleh ' + actor + '\nJob: ' + job.id + ' (' + job.target + ')\nJudul: ' + (job.title || job.file || '-') + (cleanNote ? '\nCatatan: ' + cleanNote : '') + '\nStatus kembali ke pending_approval.');
  }
  logActivity(actor, 'job_unapproved', job.id + (via ? ' (via ' + via + ')' : '') + (cleanNote ? ' — ' + cleanNote.slice(0, 100) : ''));
  return job;
}

function isAuthorizedTelegramChat(chatId) {
  const allowed = String(CFG.TELEGRAM_CHAT_ID || '').trim();
  if (!allowed) return false;
  return String(chatId || '').trim() === allowed;
}

async function handleTelegramUpdate(update, apiCallFn) {
  const callApi = apiCallFn || telegramApiCall;
  if (!update || typeof update !== 'object') return { handled: false };

  // 1. Inline keyboard button click (approve:<id> / reject:<id>)
  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message && cb.message.chat && cb.message.chat.id;
    const msgId = cb.message && cb.message.message_id;
    const origText = (cb.message && cb.message.text) || '';
    if (!isAuthorizedTelegramChat(chatId)) {
      await callApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Tidak berwenang.', show_alert: true });
      return { handled: false, unauthorized: true };
    }
    const data = String(cb.data || '');
    const m = /^(approve|reject):([a-zA-Z0-9_-]{1,64})$/.exec(data);
    if (!m) {
      await callApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Aksi tidak dikenal.' });
      return { handled: false };
    }
    const action = m[1];
    const jobId = m[2];
    const job = getJob(jobId);
    if (!job) {
      await callApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Job tidak ditemukan / sudah dihapus.', show_alert: true });
      return { handled: true, error: 'not_found' };
    }
    try {
      if (action === 'approve') {
        approveJobAction(job, 'yogi', 'telegram');
        await callApi('answerCallbackQuery', { callback_query_id: cb.id, text: '✅ Disetujui & masuk antrean!' });
        if (msgId) {
          await callApi('editMessageText', {
            chat_id: chatId,
            message_id: msgId,
            text: origText + '\n\n✅ DISETUJUI oleh Yogi (via Telegram) — masuk antrean tayang.',
            reply_markup: { inline_keyboard: [] },
          });
        }
        return { handled: true, action: 'approve', job_id: jobId };
      } else {
        requestJobRevisionAction(job, 'yogi', 'Ditolak / perlu revisi (via Telegram)', 'telegram');
        await callApi('answerCallbackQuery', { callback_query_id: cb.id, text: '✏️ Dikembalikan ke draft untuk revisi.' });
        if (msgId) {
          await callApi('editMessageText', {
            chat_id: chatId,
            message_id: msgId,
            text: origText + '\n\n✏️ DIMINTA REVISI oleh Yogi (via Telegram).\nKetik /revisi ' + jobId + ' <catatan> bila ingin menambah catatan khusus.',
            reply_markup: { inline_keyboard: [] },
          });
        }
        return { handled: true, action: 'reject', job_id: jobId };
      }
    } catch (e) {
      const errMsg = String((e && e.message) || e);
      await callApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Info: ' + errMsg.slice(0, 180), show_alert: true });
      return { handled: true, error: errMsg };
    }
  }

  // 2. Perintah teks opsional dari Yogi: /revisi <jobId> <catatan> atau /approve <jobId>
  if (update.message && update.message.text) {
    const msg = update.message;
    const chatId = msg.chat && msg.chat.id;
    if (!isAuthorizedTelegramChat(chatId)) return { handled: false, unauthorized: true };
    const text = String(msg.text || '').trim();
    const mRev = /^\/revisi\s+([a-zA-Z0-9_-]{1,64})\s+([\s\S]+)$/i.exec(text);
    if (mRev) {
      const job = getJob(mRev[1]);
      if (!job) {
        await callApi('sendMessage', { chat_id: chatId, text: 'Job ' + mRev[1] + ' tidak ditemukan.' });
        return { handled: true, error: 'not_found' };
      }
      try {
        requestJobRevisionAction(job, 'yogi', mRev[2].trim(), 'telegram');
        await callApi('sendMessage', { chat_id: chatId, text: '✏️ Catatan revisi tersimpan untuk job ' + job.id + ' dan dikirim ke ' + (job.created_by || 'pembuat') + '.' });
        return { handled: true, action: 'revisi_cmd', job_id: job.id };
      } catch (e) {
        await callApi('sendMessage', { chat_id: chatId, text: 'Gagal: ' + String(e.message || e) });
        return { handled: true, error: String(e.message || e) };
      }
    }
    const mApp = /^\/approve\s+([a-zA-Z0-9_-]{1,64})$/i.exec(text);
    if (mApp) {
      const job = getJob(mApp[1]);
      if (!job) {
        await callApi('sendMessage', { chat_id: chatId, text: 'Job ' + mApp[1] + ' tidak ditemukan.' });
        return { handled: true, error: 'not_found' };
      }
      try {
        approveJobAction(job, 'yogi', 'telegram');
        await callApi('sendMessage', { chat_id: chatId, text: '✅ Job ' + job.id + ' disetujui & masuk antrean.' });
        return { handled: true, action: 'approve_cmd', job_id: job.id };
      } catch (e) {
        await callApi('sendMessage', { chat_id: chatId, text: 'Gagal: ' + String(e.message || e) });
        return { handled: true, error: String(e.message || e) };
      }
    }
  }
  return { handled: false };
}

let tgOffset = 0;
let tgPolling = false;
let tgLastConflictLog = 0;

async function pollTelegramOnce() {
  if (tgPolling || !CFG.TELEGRAM_BOT_TOKEN || !CFG.TELEGRAM_CHAT_ID) return;
  tgPolling = true;
  try {
    const r = await telegramApiCall('getUpdates', {
      offset: tgOffset,
      timeout: 0,
      allowed_updates: ['callback_query', 'message'],
    }, 10000);
    if (!r.ok) {
      if (r.status === 409) {
        const now = Date.now();
        if (now - tgLastConflictLog > 5 * 60 * 1000) {
          tgLastConflictLog = now;
          console.error('[telegram] getUpdates conflict (409 — pastikan tidak ada webhook/poller lain memakai bot token yang sama)');
        }
      }
      return;
    }
    const updates = Array.isArray(r.result) ? r.result : [];
    for (const u of updates) {
      if (typeof u.update_id === 'number' && u.update_id >= tgOffset) {
        tgOffset = u.update_id + 1;
      }
      try {
        await handleTelegramUpdate(u);
      } catch (e) {
        console.error('[telegram] handleUpdate error:', String((e && e.message) || e));
      }
    }
  } finally {
    tgPolling = false;
  }
}

function startTelegramPoller(intervalMs) {
  const timer = setInterval(() => {
    pollTelegramOnce().catch(() => {});
  }, intervalMs || 6000);
  timer.unref();
  return timer;
}

module.exports = {
  setPostApproveHook,
  approveJobAction,
  requestJobRevisionAction,
  unapproveJobAction,
  isAuthorizedTelegramChat,
  handleTelegramUpdate,
  pollTelegramOnce,
  startTelegramPoller,
};
