// External API integrations: OmniRoute AI, Facebook Graph API, YouTube Data API (upload + thumbnail + comments), Analytics, Telegram
'use strict';

const fs = require('fs');
const path = require('path');
const {
  CFG, FB_PAGE_ID, ANALYTICS_CACHE,
  AI_DAILY_QUOTA, AI_CIRCUIT_FAILS, AI_CIRCUIT_COOLDOWN_MS,
  getOmniBase, getOmniKey, atomicWriteFile, updateEnvKey, fetchWithTimeout,
} = require('./config');
const { listJobs, listDestinations, getDestination, updateDestination, resolveThumbnail, aiLog, aiUsageToday } = require('./store');
const { recordYtQuota } = require('./yt-quota');

function getYtApiBase() {
  return String(CFG.YT_API_BASE || process.env.YT_API_BASE || 'https://www.googleapis.com/youtube/v3').replace(/\/$/, '');
}
function getYtUploadBase() {
  return String(CFG.YT_UPLOAD_BASE || process.env.YT_UPLOAD_BASE || 'https://www.googleapis.com/upload/youtube/v3').replace(/\/$/, '');
}
function getYtTokenUrl() {
  return String(CFG.YT_TOKEN_URL || process.env.YT_TOKEN_URL || 'https://oauth2.googleapis.com/token');
}

// ---- Telegram optional notifications & Bot API helpers (zero deps) ----
function getTelegramStatus() {
  return {
    configured: !!(CFG.TELEGRAM_BOT_TOKEN && CFG.TELEGRAM_CHAT_ID),
    chat_id: CFG.TELEGRAM_CHAT_ID || '',
  };
}

async function telegramApiCall(method, payload, timeoutMs) {
  const token = CFG.TELEGRAM_BOT_TOKEN;
  if (!token) return { ok: false, skipped: true };
  try {
    const res = await fetchWithTimeout('https://api.telegram.org/bot' + encodeURIComponent(token) + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    }, timeoutMs || 10000);
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.ok) {
      const err = (d && d.description) || ('Telegram HTTP ' + res.status);
      return { ok: false, status: res.status, error: err };
    }
    return { ok: true, result: d.result };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function sendTelegram(text, extra) {
  const token = CFG.TELEGRAM_BOT_TOKEN;
  const chatId = CFG.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { ok: false, skipped: true };
  const payload = Object.assign({
    chat_id: chatId,
    text: String(text || '').slice(0, 3800),
    disable_web_page_preview: true,
  }, extra || {});
  const r = await telegramApiCall('sendMessage', payload, 10000);
  if (!r.ok && !r.skipped) console.error('[telegram] gagal kirim:', r.error);
  return r;
}

function notifyTelegramAsync(text, extra) {
  if (!CFG.TELEGRAM_BOT_TOKEN || !CFG.TELEGRAM_CHAT_ID) return;
  sendTelegram(text, extra).catch(() => {});
}

function sendTelegramApprovalRequest(job, requestedBy, warnings) {
  if (!CFG.TELEGRAM_BOT_TOKEN || !CFG.TELEGRAM_CHAT_ID) return;
  const lines = [
    '📝 [KontenHub] Minta Approval',
    'Job: ' + job.id,
    'Dari: ' + (requestedBy || job.created_by || '-'),
    'Target: ' + job.target,
    'Judul: ' + (job.title || job.file),
    'File: ' + job.file,
  ];
  if (job.scheduled_at) {
    const wib = new Date(new Date(job.scheduled_at).getTime() + 7 * 3600 * 1000);
    lines.push('Jadwal: ' + wib.toISOString().slice(0, 16).replace('T', ' ') + ' WIB');
  }
  if (job.thumbnail) lines.push('Thumbnail: ' + job.thumbnail);
  if (job.caption) lines.push('\nCaption:\n' + String(job.caption).slice(0, 500));
  if (Array.isArray(warnings) && warnings.length) {
    lines.push('\n⚠️ Peringatan:\n' + warnings.map(w => '- ' + w.message).join('\n'));
  }
  notifyTelegramAsync(lines.join('\n'), {
    reply_markup: {
      inline_keyboard: [[
        { text: '✅ Approve', callback_data: 'approve:' + job.id },
        { text: '✏️ Revisi / Tolak', callback_data: 'reject:' + job.id },
      ]],
    },
  });
}

// ---- Outbound Agent Webhook Trigger (opsional untuk Muse Jkowi / Vigay) ----
function agentWebhookEnvKey(user) {
  return 'AGENT_WEBHOOK_' + String(user || '').toUpperCase();
}

function getAgentWebhookUrl(user) {
  return (CFG[agentWebhookEnvKey(user)] || '').trim();
}

async function sendAgentWebhook(targetUser, event, payload) {
  const url = getAgentWebhookUrl(targetUser);
  if (!url) return { ok: false, skipped: true };
  const headers = { 'Content-Type': 'application/json' };
  if (CFG.AGENT_WEBHOOK_SECRET) headers['X-KontenHub-Secret'] = CFG.AGENT_WEBHOOK_SECRET;
  const body = {
    event,
    agent: targetUser,
    from: (payload && payload.from) || 'system',
    summary: (payload && payload.summary) || '',
    data: (payload && payload.data) || {},
    at: new Date().toISOString(),
  };
  try {
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }, 8000);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const err = 'Webhook HTTP ' + res.status + ': ' + txt.slice(0, 160);
      console.error('[webhook]', targetUser, err);
      return { ok: false, error: err };
    }
    return { ok: true, status: res.status };
  } catch (e) {
    const err = String((e && e.message) || e);
    console.error('[webhook]', targetUser, 'error:', err);
    return { ok: false, error: err };
  }
}

function triggerAgentWebhookAsync(targetUser, event, payload) {
  if (!getAgentWebhookUrl(targetUser)) return;
  sendAgentWebhook(targetUser, event, payload).catch(() => {});
}

// ---- OmniRoute AI + Model Config + Auto-Fallback + Circuit Breaker ----
const DEFAULT_AI_MODEL = 'agy/gemini-3.5-flash-lite';
const DEFAULT_AI_FALLBACK = 'auto/gemini';
const aiCircuit = { fails: 0, trippedAt: 0 };
let omniModelsCache = { at: 0, models: [] };

function getAiModelConfig() {
  return {
    primary: (CFG.AI_MODEL || DEFAULT_AI_MODEL).trim(),
    fallback: (CFG.AI_FALLBACK_MODEL !== undefined ? CFG.AI_FALLBACK_MODEL : DEFAULT_AI_FALLBACK).trim(),
  };
}

async function listOmniModels(force) {
  const now = Date.now();
  if (!force && omniModelsCache.models.length && (now - omniModelsCache.at) < 5 * 60 * 1000) {
    return omniModelsCache.models;
  }
  const omniKey = getOmniKey();
  if (!omniKey) return [];
  try {
    const res = await fetchWithTimeout(getOmniBase() + '/models', {
      headers: { 'Authorization': 'Bearer ' + omniKey },
    }, 10000);
    if (!res.ok) return omniModelsCache.models;
    const d = await res.json().catch(() => ({}));
    const list = (d.data || []).map(x => x && x.id).filter(Boolean).sort();
    omniModelsCache = { at: now, models: list };
    return list;
  } catch (e) {
    return omniModelsCache.models;
  }
}

function isAiCircuitOpen(now) {
  const t = now || Date.now();
  return aiCircuit.fails >= AI_CIRCUIT_FAILS && (t - aiCircuit.trippedAt) < AI_CIRCUIT_COOLDOWN_MS;
}

function getAiCircuitStatus() {
  const now = Date.now();
  const tripped = isAiCircuitOpen(now);
  const remainingMs = tripped ? Math.max(0, AI_CIRCUIT_COOLDOWN_MS - (now - aiCircuit.trippedAt)) : 0;
  return {
    fails: aiCircuit.fails,
    tripped,
    cooldown_ms: AI_CIRCUIT_COOLDOWN_MS,
    remaining_ms: remainingMs,
  };
}

async function omniChat(messages, model) {
  const omniKey = getOmniKey();
  if (!omniKey) throw new Error('OMNIROUTE_API_KEY belum diset');
  const chosen = model || getAiModelConfig().primary;
  const res = await fetchWithTimeout(getOmniBase() + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + omniKey },
    body: JSON.stringify({ model: chosen, messages }),
  }, 60000);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error('OmniRoute HTTP ' + res.status + ': ' + body.slice(0, 300));
  }
  const data = await res.json();
  return (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
}

async function callOmniChat(agent, messages, opts) {
  opts = opts || {};
  const now = Date.now();
  if (isAiCircuitOpen(now)) {
    return { ok: false, error: 'AI sedang cooldown (gagal beruntun). Coba lagi beberapa menit lagi.', circuit: true };
  }
  if (aiCircuit.fails >= AI_CIRCUIT_FAILS && now - aiCircuit.trippedAt >= AI_CIRCUIT_COOLDOWN_MS) {
    aiCircuit.fails = 0;
    aiCircuit.trippedAt = 0;
  }
  const used = aiUsageToday(agent);
  if (used >= AI_DAILY_QUOTA) {
    return { ok: false, error: 'Kuota AI harian ' + agent + ' habis (' + AI_DAILY_QUOTA + '/hari).' };
  }
  const cfgModel = getAiModelConfig();
  const primary = opts.model || cfgModel.primary;
  const fallback = opts.noFallback ? '' : cfgModel.fallback;
  const candidates = [primary];
  if (fallback && fallback !== primary) candidates.push(fallback);

  const t0 = Date.now();
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const m = candidates[i];
    try {
      const text = await omniChat(messages, m);
      aiCircuit.fails = 0;
      aiCircuit.trippedAt = 0;
      aiLog({
        at: new Date().toISOString(),
        agent,
        model: m,
        fallback: i > 0,
        status: 'ok',
        ms: Date.now() - t0,
        task_id: opts.task_id || null,
      });
      return { ok: true, text, model: m, used_fallback: i > 0 };
    } catch (e) {
      lastErr = e;
      console.error('[ai] gagal model', m, String((e && e.message) || e).slice(0, 200));
    }
  }
  aiCircuit.fails++;
  if (aiCircuit.fails >= AI_CIRCUIT_FAILS) aiCircuit.trippedAt = Date.now();
  const msg = String((lastErr && lastErr.message) || lastErr || 'AI error');
  aiLog({
    at: new Date().toISOString(),
    agent,
    model: primary,
    status: 'error',
    error: msg.slice(0, 300),
    ms: Date.now() - t0,
    task_id: opts.task_id || null,
  });
  return { ok: false, error: msg.slice(0, 300) };
}

// ---- Dynamic YouTube & Facebook Destination Resolvers ----
function resolveYtDest(channelOrTarget) {
  const raw = String(channelOrTarget || 'yt-moodbyte').trim().toLowerCase();
  if (raw === 'moodbyte') return getDestination('yt-moodbyte');
  if (raw === 'askhila') return getDestination('yt-askhila');
  const direct = getDestination(raw);
  if (direct && direct.platform === 'youtube') return direct;
  const prefixed = getDestination('yt-' + raw);
  if (prefixed && prefixed.platform === 'youtube') return prefixed;
  return null;
}

function resolveFbDest(targetId) {
  const raw = String(targetId || 'fb-moodbyte').trim().toLowerCase();
  const direct = getDestination(raw);
  if (direct && direct.platform === 'facebook') return direct;
  return getDestination('fb-moodbyte');
}

function getFbDestConfig(targetId) {
  const dest = resolveFbDest(targetId);
  const pageId = (dest && dest.page_id) || FB_PAGE_ID;
  const envKey = (dest && dest.env_token_key) || 'FB_MOODBYTE_PAGE_TOKEN';
  return { dest, pageId, envKey, token: CFG[envKey] || '' };
}

// ---- YouTube OAuth (dinamis untuk semua channel YT) ----
const YT_ACCESS = {}; // destId -> { token, expires_at }

function clearYtAccess(channelOrTarget) {
  const dest = resolveYtDest(channelOrTarget);
  const key = dest ? dest.id : String(channelOrTarget || '');
  delete YT_ACCESS[key];
  delete YT_ACCESS[channelOrTarget];
}

async function ytAccessToken(channelOrTarget) {
  const dest = resolveYtDest(channelOrTarget);
  if (!dest) throw new Error('channel YT tidak dikenal: ' + channelOrTarget);
  const cacheKey = dest.id;
  const now = Date.now();
  const cached = YT_ACCESS[cacheKey];
  if (cached && cached.expires_at > now + 60000) return cached.token;
  const refresh = CFG[dest.env_token_key];
  if (!refresh) throw new Error('refresh token YT ' + dest.id + ' (' + dest.env_token_key + ') belum diset');
  if (!CFG.YT_CLIENT_ID || !CFG.YT_CLIENT_SECRET) throw new Error('YT_CLIENT_ID / YT_CLIENT_SECRET belum diset');
  const res = await fetchWithTimeout(getYtTokenUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CFG.YT_CLIENT_ID,
      client_secret: CFG.YT_CLIENT_SECRET,
      refresh_token: refresh,
      grant_type: 'refresh_token',
    }),
  }, 20000);
  if (!res.ok) throw new Error('YT token refresh HTTP ' + res.status + ': ' + (await res.text()).slice(0, 200));
  const d = await res.json();
  YT_ACCESS[cacheKey] = { token: d.access_token, expires_at: now + (d.expires_in || 3600) * 1000 };
  return d.access_token;
}

function ytAuthUrl(channelOrTarget) {
  const dest = resolveYtDest(channelOrTarget);
  const state = dest ? dest.id : String(channelOrTarget || 'yt-moodbyte');
  const scope = encodeURIComponent(
    'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.force-ssl'
  );
  return 'https://accounts.google.com/o/oauth2/v2/auth?client_id=' + encodeURIComponent(CFG.YT_CLIENT_ID || '') +
    '&redirect_uri=' + encodeURIComponent('http://localhost') +
    '&response_type=code&scope=' + scope + '&access_type=offline&prompt=consent&state=' + encodeURIComponent(state);
}

async function ytExchangeAuthCode(channelOrTarget, code) {
  const dest = resolveYtDest(channelOrTarget);
  if (!dest) throw Object.assign(new Error('channel YT tidak dikenal: ' + channelOrTarget), { status: 400 });
  if (!CFG.YT_CLIENT_ID || !CFG.YT_CLIENT_SECRET) {
    throw Object.assign(new Error('YT_CLIENT_ID / YT_CLIENT_SECRET belum diset'), { status: 500 });
  }
  const tok = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CFG.YT_CLIENT_ID,
      client_secret: CFG.YT_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: 'http://localhost',
    }),
  }, 20000);
  if (!tok.ok) {
    throw Object.assign(new Error('token exchange HTTP ' + tok.status + ': ' + (await tok.text()).slice(0, 300)), { status: 400 });
  }
  const d = await tok.json();
  if (!d.refresh_token) {
    throw Object.assign(new Error('tidak ada refresh_token (coba lagi dengan prompt=consent — URL sudah menyertakannya)'), { status: 400 });
  }
  updateEnvKey(dest.env_token_key, d.refresh_token);
  try { updateDestination(dest.id, { token_updated_at: new Date().toISOString() }); } catch (e) {}
  clearYtAccess(dest.id);
  try { fs.unlinkSync(ANALYTICS_CACHE); } catch (e) {}
  return { ok: true, channel: dest.id, env_key: dest.env_token_key, token_updated_at: new Date().toISOString() };
}

// ---- Posters (low-RAM streaming for Redmi 4X, dinamis untuk semua Page FB & Channel YT) ----
async function postToFacebook(job, fileAbs) {
  const { pageId, envKey, token } = getFbDestConfig(job.target);
  if (!token) throw new Error(envKey + ' belum diset');
  const st = fs.statSync(fileAbs);
  if (!st.size) throw new Error('file video kosong (0 byte)');
  const blob = typeof fs.openAsBlob === 'function'
    ? await fs.openAsBlob(fileAbs, { type: 'video/mp4' })
    : new Blob([fs.readFileSync(fileAbs)], { type: 'video/mp4' });
  const form = new FormData();
  form.append('source', blob, path.basename(fileAbs));
  form.append('title', job.title || path.basename(fileAbs));
  form.append('description', job.caption || job.title || '');
  form.append('access_token', token);
  const res = await fetchWithTimeout('https://graph.facebook.com/v21.0/' + encodeURIComponent(pageId) + '/videos', {
    method: 'POST',
    body: form,
  }, 5 * 60 * 1000);
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('FB Graph HTTP ' + res.status + ': ' + JSON.stringify(d).slice(0, 300));
  return { post_id: d.id, url: 'https://www.facebook.com/' + pageId + '/videos/' + d.id };
}

async function uploadYtThumbnail(videoId, thumbRelPath, accessToken) {
  const info = resolveThumbnail(thumbRelPath);
  const buf = fs.readFileSync(info.abs);
  const res = await fetchWithTimeout(
    getYtUploadBase() + '/thumbnails/set?uploadType=media&videoId=' + encodeURIComponent(videoId),
    {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + accessToken,
        'Content-Type': info.mime,
        'Content-Length': String(buf.length),
      },
      body: buf,
    },
    30000
  );
  recordYtQuota('thumbnails.set', 50, 'video=' + videoId);
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error('YT thumbnail HTTP ' + res.status + ': ' + t.slice(0, 200));
  }
  return true;
}

async function postToYouTube(job, fileAbs, opts) {
  opts = opts || {};
  const dest = resolveYtDest(job.target);
  if (!dest) throw new Error('target YouTube tidak dikenal: ' + job.target);
  const access = await ytAccessToken(dest.id);
  const total = fs.statSync(fileAbs).size;
  if (!total) throw new Error('file video kosong (0 byte)');
  const isPreupload = !!(opts.preupload && (opts.publishAt || job.scheduled_at));
  const publishAtIso = isPreupload ? new Date(opts.publishAt || job.scheduled_at).toISOString() : null;
  const statusObj = isPreupload
    ? { privacyStatus: 'private', publishAt: publishAtIso, selfDeclaredMadeForKids: false }
    : { privacyStatus: job.privacyStatus || dest.privacy_default || 'public', selfDeclaredMadeForKids: false };
  const meta = {
    snippet: {
      title: job.title || path.basename(fileAbs),
      description: job.caption || job.title || '',
      tags: job.tags || [],
      categoryId: job.categoryId || (dest.id === 'yt-askhila' ? '10' : '22'),
    },
    status: statusObj,
  };
  const init = await fetchWithTimeout(getYtUploadBase() + '/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + access,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(total),
      'X-Upload-Content-Type': 'video/mp4',
    },
    body: JSON.stringify(meta),
  }, 30000);
  recordYtQuota('videos.insert', 1600, (isPreupload ? 'preupload:' : 'jit:') + dest.id + ':' + (job.id || ''));
  if (!init.ok) {
    const t = await init.text().catch(() => '');
    throw new Error('YT resumable init HTTP ' + init.status + ': ' + t.slice(0, 300));
  }
  const sessionUrl = init.headers.get('location');
  if (!sessionUrl) throw new Error('YT resumable init: tidak ada session URL');

  const finish = async (d) => {
    if (!d.id) throw new Error('YT upload selesai tapi tidak ada video id');
    const isShort = job.isShort !== false;
    const out = {
      post_id: d.id,
      url: isShort ? 'https://www.youtube.com/shorts/' + d.id : 'https://www.youtube.com/watch?v=' + d.id,
      privacyStatus: statusObj.privacyStatus,
    };
    if (isPreupload && publishAtIso) {
      out.publish_at = publishAtIso;
      out.scheduled_on_platform = true;
    }
    if (job.thumbnail) {
      try {
        await uploadYtThumbnail(d.id, job.thumbnail, access);
        out.thumbnail_uploaded = true;
      } catch (e) {
        out.thumbnail_error = String((e && e.message) || e).slice(0, 200);
        console.error('[yt] gagal upload thumbnail:', out.thumbnail_error);
      }
    }
    return out;
  };

  const queryOffset = async () => {
    const q = await fetchWithTimeout(sessionUrl, {
      method: 'PUT',
      headers: { 'Content-Length': '0', 'Content-Range': 'bytes */' + total },
    }, 30000);
    if (q.status === 200 || q.status === 201) return { done: await q.json().catch(() => ({})) };
    if (q.status === 308) {
      const range = q.headers.get('range');
      if (range) {
        const m = /bytes=0-(\d+)/.exec(range);
        if (m) return { offset: parseInt(m[1], 10) + 1 };
      }
      return { offset: 0 };
    }
    const t = await q.text().catch(() => '');
    throw new Error('YT status query HTTP ' + q.status + ': ' + t.slice(0, 200));
  };

  const CHUNK = 256 * 1024;
  const chunkBuf = Buffer.allocUnsafe(CHUNK);
  const fd = fs.openSync(fileAbs, 'r');
  try {
    let offset = 0, fails = 0, lastErr = null;
    while (offset < total) {
      const len = Math.min(CHUNK, total - offset);
      const bytesRead = fs.readSync(fd, chunkBuf, 0, len, offset);
      if (bytesRead <= 0) throw new Error('gagal membaca file video pada offset ' + offset);
      const end = offset + bytesRead;
      let res = null;
      try {
        res = await fetchWithTimeout(sessionUrl, {
          method: 'PUT',
          headers: {
            'Content-Length': String(bytesRead),
            'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + total,
          },
          body: chunkBuf.subarray(0, bytesRead),
        }, 60000);
      } catch (e) { lastErr = e; res = null; }
      if (res && (res.status === 200 || res.status === 201)) return await finish(await res.json().catch(() => ({})));
      if (res && res.status !== 308 && res.status < 500) {
        const t = await res.text().catch(() => '');
        throw new Error('YT upload chunk HTTP ' + res.status + ': ' + t.slice(0, 200));
      }
      try {
        const q = await queryOffset();
        if (q.done) return await finish(q.done);
        if (q.offset > offset) { offset = q.offset; fails = 0; }
        else { fails++; if (fails >= 5) throw lastErr || new Error('YT upload macet di byte ' + offset + '/' + total); }
      } catch (e) {
        fails++;
        if (fails >= 5) throw e;
      }
    }
    throw lastErr || new Error('YT upload tidak selesai');
  } finally {
    try { fs.closeSync(fd); } catch (e) {}
  }
}

// Sinkronisasi edit metadata / jadwal (publishAt) / thumbnail untuk video YouTube yang sudah ter-upload
async function updateYouTubeVideo(job, opts) {
  opts = opts || {};
  const dest = resolveYtDest(job.target);
  if (!dest) throw new Error('target YouTube tidak dikenal: ' + job.target);
  const videoId = (job.result && job.result.post_id) || job.platform_post_id || '';
  if (!videoId) throw new Error('video ID YouTube tidak ditemukan pada job ' + job.id);
  const access = await ytAccessToken(dest.id);
  const isScheduled = job.status === 'scheduled_on_platform' || !!(job.result && job.result.scheduled_on_platform);
  const statusObj = {
    privacyStatus: isScheduled ? 'private' : (job.privacyStatus || dest.privacy_default || 'public'),
    selfDeclaredMadeForKids: false,
  };
  if (isScheduled && (job.scheduled_at || job.publish_at)) {
    statusObj.publishAt = new Date(job.scheduled_at || job.publish_at).toISOString();
  }
  const payload = {
    id: videoId,
    snippet: {
      title: String(job.title || path.basename(job.file || '')).trim(),
      description: String(job.caption || job.title || ''),
      tags: Array.isArray(job.tags) ? job.tags : [],
      categoryId: job.categoryId || (dest.id === 'yt-askhila' ? '10' : '22'),
    },
    status: statusObj,
  };
  const res = await fetchWithTimeout(getYtApiBase() + '/videos?part=snippet,status', {
    method: 'PUT',
    headers: {
      'Authorization': 'Bearer ' + access,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify(payload),
  }, 25000);
  recordYtQuota('videos.update', 50, dest.id + ':' + videoId);
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error('YT videos.update HTTP ' + res.status + ': ' + t.slice(0, 260));
  }
  const out = { ok: true, video_id: videoId, publish_at: statusObj.publishAt || null, thumbnail_updated: false };
  if (job.thumbnail && (opts.thumbnailChanged || job.synced_thumbnail !== job.thumbnail)) {
    await uploadYtThumbnail(videoId, job.thumbnail, access);
    out.thumbnail_updated = true;
  }
  return out;
}

// Hapus video terjadwal di YouTube saat job dibatalkan/dihapus
async function deleteYouTubeVideo(job) {
  const dest = resolveYtDest(job.target);
  if (!dest) throw new Error('target YouTube tidak dikenal: ' + job.target);
  const videoId = (job.result && job.result.post_id) || job.platform_post_id || '';
  if (!videoId) return { ok: true, skipped: true, reason: 'no_video_id' };
  const access = await ytAccessToken(dest.id);
  const res = await fetchWithTimeout(getYtApiBase() + '/videos?id=' + encodeURIComponent(videoId), {
    method: 'DELETE',
    headers: { 'Authorization': 'Bearer ' + access },
  }, 25000);
  recordYtQuota('videos.delete', 50, dest.id + ':' + videoId);
  if (res.status === 204 || res.status === 200 || res.status === 404) {
    return { ok: true, video_id: videoId, already_gone: res.status === 404 };
  }
  const t = await res.text().catch(() => '');
  throw new Error('YT videos.delete HTTP ' + res.status + ': ' + t.slice(0, 240));
}

// ---- Analytics, Facebook Comments & YouTube Comments ----
async function fbVideoStats(videoId, targetId) {
  const { envKey, token } = getFbDestConfig(targetId);
  if (!token) throw new Error('token FB (' + envKey + ') belum diset');
  const res = await fetchWithTimeout(
    'https://graph.facebook.com/v21.0/' + encodeURIComponent(videoId) + '?fields=likes.summary(true),comments.summary(true)&access_token=' + encodeURIComponent(token),
    {}, 20000
  );
  if (!res.ok) throw new Error('FB video HTTP ' + res.status + ': ' + (await res.text()).slice(0, 200));
  const d = await res.json();
  let views = null, insightsError = null;
  try {
    const r2 = await fetchWithTimeout(
      'https://graph.facebook.com/v21.0/' + encodeURIComponent(videoId) + '/video_insights?metric=total_video_views&access_token=' + encodeURIComponent(token),
      {}, 20000
    );
    if (r2.ok) {
      const d2 = await r2.json();
      const row = (d2.data || []).find(x => x.name === 'total_video_views');
      const v = row && row.values && row.values[0] && row.values[0].value;
      views = typeof v === 'number' ? v : 0;
    } else {
      const t = await r2.text();
      insightsError = 'FB video_insights HTTP ' + r2.status + ': ' + t.slice(0, 160);
      console.error('[analytics]', insightsError, 'video', videoId);
    }
  } catch (e) {
    insightsError = String(e && e.message || e).slice(0, 160);
    console.error('[analytics] FB video_insights error', videoId, insightsError);
  }
  return {
    views,
    likes: d.likes && d.likes.summary ? d.likes.summary.total_count : null,
    comments: d.comments && d.comments.summary ? d.comments.summary.total_count : null,
    insights_error: insightsError,
  };
}

async function ytVideoStats(videoId, channel) {
  const access = await ytAccessToken(channel);
  const res = await fetchWithTimeout(
    'https://www.googleapis.com/youtube/v3/videos?part=statistics&id=' + encodeURIComponent(videoId),
    { headers: { 'Authorization': 'Bearer ' + access } },
    20000
  );
  if (res.status === 403) {
    const t = await res.text().catch(() => '');
    const scopeErr = /insufficient.*scope|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(t);
    return {
      needs_reauth: scopeErr,
      error: scopeErr ? 'scope upload-only: perlu re-auth dengan youtube.readonly' : 'YT HTTP 403: ' + t.slice(0, 150),
    };
  }
  if (!res.ok) throw new Error('YT stats HTTP ' + res.status + ': ' + (await res.text()).slice(0, 200));
  const d = await res.json();
  const s = (d.items && d.items[0] && d.items[0].statistics) || {};
  return {
    views: s.viewCount != null ? parseInt(s.viewCount, 10) : null,
    likes: s.likeCount != null ? parseInt(s.likeCount, 10) : null,
    comments: s.commentCount != null ? parseInt(s.commentCount, 10) : null,
  };
}

async function getAnalytics(force) {
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(ANALYTICS_CACHE, 'utf8')); } catch (e) {}
  if (!force && cache && cache.fetched_at && (Date.now() - new Date(cache.fetched_at).getTime()) < 3600 * 1000) {
    return cache;
  }
  const posted = listJobs().filter(j => j.status === 'posted' && j.result && j.result.post_id);
  const rows = [];
  for (const j of posted) {
    const row = {
      job_id: j.id,
      title: j.title || j.file,
      target: j.target,
      file: j.file,
      posted_at: j.posted_at || null,
      url: j.result.url || null,
      post_id: j.result.post_id || null,
      views: null, likes: null, comments: null,
      error: null, needs_reauth: false,
    };
    try {
      const dest = getDestination(j.target);
      const isFb = dest ? dest.platform === 'facebook' : j.target.startsWith('fb-');
      if (isFb) {
        Object.assign(row, await fbVideoStats(j.result.post_id, j.target));
        if (row.views == null && row.insights_error) {
          row.error = /read_insights|\(#200\)|permission/i.test(row.insights_error)
            ? 'FB views tidak terbaca: izin read_insights tidak ada di token Page'
            : row.insights_error;
        }
        delete row.insights_error;
      } else {
        Object.assign(row, await ytVideoStats(j.result.post_id, j.target));
      }
    } catch (e) {
      row.error = String(e && e.message || e).slice(0, 200);
    }
    rows.push(row);
  }
  const isFbRow = (r) => {
    const d = getDestination(r.target);
    return d ? d.platform === 'facebook' : String(r.target || '').startsWith('fb-');
  };
  const out = {
    fetched_at: new Date().toISOString(),
    rows,
    totals: {
      fb_views: rows.filter(isFbRow).reduce((a, r) => a + (r.views || 0), 0),
      yt_views: rows.filter(r => !isFbRow(r)).reduce((a, r) => a + (r.views || 0), 0),
      posted: rows.length,
    },
  };
  try { atomicWriteFile(ANALYTICS_CACHE, JSON.stringify(out, null, 2)); } catch (e) {}
  return out;
}

async function fbListComments(videoId, targetId) {
  const { envKey, token } = getFbDestConfig(targetId);
  if (!token) throw Object.assign(new Error('token FB (' + envKey + ') belum diset'), { status: 500 });
  const r = await fetchWithTimeout(
    'https://graph.facebook.com/v21.0/' + encodeURIComponent(videoId) + '/comments?fields=id,from{name},message,created_time&limit=50&access_token=' + encodeURIComponent(token),
    {}, 20000
  );
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error((d.error && d.error.message) || 'FB HTTP ' + r.status), { status: r.status });
  return d.data || [];
}

async function fbReplyComment(commentId, message, targetId) {
  const { envKey, token } = getFbDestConfig(targetId);
  if (!token) throw Object.assign(new Error('token FB (' + envKey + ') belum diset'), { status: 500 });
  const r = await fetchWithTimeout(
    'https://graph.facebook.com/v21.0/' + encodeURIComponent(commentId) + '/comments',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ message, access_token: token }),
    },
    20000
  );
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error((d.error && d.error.message) || 'FB HTTP ' + r.status), { status: r.status });
  return d;
}

async function ytListComments(videoId, channel) {
  const access = await ytAccessToken(channel);
  const r = await fetchWithTimeout(
    'https://www.googleapis.com/youtube/v3/commentThreads?part=snippet&videoId=' + encodeURIComponent(videoId) + '&maxResults=50&order=time',
    { headers: { 'Authorization': 'Bearer ' + access } },
    20000
  );
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (d.error && d.error.message) || ('YT HTTP ' + r.status);
    const err = new Error(msg);
    err.status = r.status;
    if (r.status === 403 && /insufficient.*scope|commentsDisabled/i.test(JSON.stringify(d))) {
      err.needs_reauth = /insufficient.*scope/i.test(JSON.stringify(d));
    }
    throw err;
  }
  return (d.items || []).map(item => {
    const top = item.snippet && item.snippet.topLevelComment;
    const sn = (top && top.snippet) || {};
    return {
      id: (top && top.id) || item.id,
      author: sn.authorDisplayName || '?',
      message: sn.textOriginal || sn.textDisplay || '',
      created_time: sn.publishedAt || null,
      reply_count: (item.snippet && item.snippet.totalReplyCount) || 0,
    };
  });
}

async function ytReplyComment(parentId, channel, message) {
  const access = await ytAccessToken(channel);
  const r = await fetchWithTimeout(
    'https://www.googleapis.com/youtube/v3/comments?part=snippet',
    {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: JSON.stringify({ snippet: { parentId, textOriginal: message } }),
    },
    20000
  );
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const raw = JSON.stringify(d);
    const scopeErr = r.status === 403 && /insufficient.*scope|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(raw);
    const err = new Error(scopeErr
      ? 'Token YT belum punya izin balas komentar (youtube.force-ssl) — silakan Re-auth YouTube di halaman Analitik.'
      : ((d.error && d.error.message) || ('YT HTTP ' + r.status)));
    err.status = r.status;
    err.needs_reauth = scopeErr;
    throw err;
  }
  return d;
}

// ---- Verifikasi pasca-posting (#6): cek video benar-benar ada, privacy & judul sesuai ----
async function verifyYouTubePost(videoId, channel, job) {
  const checkedAt = new Date().toISOString();
  const dest = resolveYtDest(channel || (job && job.target));
  const expectedPrivacy = (job && job.privacyStatus) || (dest && dest.privacy_default) || 'public';
  const expectedTitle = String(job.title || path.basename(job.file || '')).trim();
  try {
    const access = await ytAccessToken(channel);
    const res = await fetchWithTimeout(
      getYtApiBase() + '/videos?part=snippet,status,processingDetails&id=' + encodeURIComponent(videoId),
      { headers: { 'Authorization': 'Bearer ' + access } },
      20000
    );
    recordYtQuota('videos.list', 1, 'verify:' + videoId);
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      return {
        checked_at: checkedAt,
        ok: false,
        checks: { exists: false, privacy_ok: false, title_ok: false },
        expected: { privacyStatus: expectedPrivacy, title: expectedTitle },
        actual: null,
        issues: ['gagal cek balik YouTube HTTP ' + res.status + ': ' + t.slice(0, 160)],
      };
    }
    const d = await res.json();
    const item = d.items && d.items[0];
    if (!item) {
      return {
        checked_at: checkedAt,
        ok: false,
        checks: { exists: false, privacy_ok: false, title_ok: false },
        expected: { privacyStatus: expectedPrivacy, title: expectedTitle },
        actual: null,
        issues: ['video tidak ditemukan di YouTube API setelah upload (' + videoId + ')'],
      };
    }
    const actualPrivacy = item.status && item.status.privacyStatus || null;
    const actualTitle = (item.snippet && item.snippet.title || '').trim();
    const uploadStatus = item.status && item.status.uploadStatus || null;
    const rejectionReason = item.status && item.status.rejectionReason || null;
    const failureReason = item.status && item.status.failureReason || null;
    const procStatus = item.processingDetails && item.processingDetails.processingStatus || null;
    const issues = [];
    const privacyOk = actualPrivacy === expectedPrivacy;
    if (!privacyOk) issues.push('privacy tidak sesuai: diharapkan "' + expectedPrivacy + '", aktual "' + actualPrivacy + '"');
    const titleOk = !expectedTitle || actualTitle === expectedTitle;
    if (!titleOk) issues.push('judul tidak sesuai: diharapkan "' + expectedTitle + '", aktual "' + actualTitle + '"');
    if (uploadStatus === 'rejected' || uploadStatus === 'failed') {
      issues.push('status upload YouTube bermasalah (' + uploadStatus + (rejectionReason ? ': ' + rejectionReason : '') + (failureReason ? ': ' + failureReason : '') + ')');
    }
    if (procStatus === 'failed' || procStatus === 'terminated') {
      issues.push('pemrosesan YouTube gagal (' + procStatus + ')');
    }
    if (job.thumbnail && job.result && job.result.thumbnail_error) {
      issues.push('thumbnail custom gagal dipasang: ' + job.result.thumbnail_error);
    }
    return {
      checked_at: checkedAt,
      ok: issues.length === 0,
      pending_processing: procStatus === 'processing',
      hard_failure: uploadStatus === 'rejected' || uploadStatus === 'failed' || procStatus === 'failed' || procStatus === 'terminated',
      checks: { exists: true, privacy_ok: privacyOk, title_ok: titleOk, upload_status: uploadStatus, processing_status: procStatus },
      expected: { privacyStatus: expectedPrivacy, title: expectedTitle },
      actual: { privacyStatus: actualPrivacy, title: actualTitle, uploadStatus, processingStatus: procStatus, rejectionReason, failureReason },
      issues,
    };
  } catch (e) {
    return {
      checked_at: checkedAt,
      ok: false,
      checks: { exists: false, privacy_ok: false, title_ok: false },
      expected: { privacyStatus: expectedPrivacy, title: expectedTitle },
      actual: null,
      issues: ['error verifikasi YT: ' + String((e && e.message) || e).slice(0, 160)],
    };
  }
}

async function verifyFacebookPost(videoId, job) {
  const checkedAt = new Date().toISOString();
  const expectedTitle = String(job.title || '').trim();
  const { envKey, token } = getFbDestConfig(job.target);
  if (!token) {
    return { checked_at: checkedAt, ok: false, checks: { exists: false }, issues: ['token FB (' + envKey + ') tidak ada saat verifikasi'] };
  }
  try {
    const res = await fetchWithTimeout(
      'https://graph.facebook.com/v21.0/' + encodeURIComponent(videoId) + '?fields=id,title,description,status,published&access_token=' + encodeURIComponent(token),
      {}, 20000
    );
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      return {
        checked_at: checkedAt,
        ok: false,
        checks: { exists: false, published_ok: false, title_ok: false },
        expected: { published: true, title: expectedTitle },
        actual: null,
        issues: ['gagal cek balik FB HTTP ' + res.status + ': ' + t.slice(0, 160)],
      };
    }
    const d = await res.json();
    const exists = !!d.id;
    const videoStatus = d.status && d.status.video_status;
    const publishedOk = d.published !== false && videoStatus !== 'error';
    const actualTitle = String(d.title || '').trim();
    const titleOk = !expectedTitle || !actualTitle || actualTitle === expectedTitle;
    const issues = [];
    if (!exists) issues.push('video tidak ditemukan di Facebook Graph API');
    if (!publishedOk) issues.push('status video FB bermasalah (published=' + d.published + ', status=' + videoStatus + ')');
    if (!titleOk) issues.push('judul FB berbeda: diharapkan "' + expectedTitle + '", aktual "' + actualTitle + '"');
    return {
      checked_at: checkedAt,
      ok: issues.length === 0,
      checks: { exists, published_ok: publishedOk, title_ok: titleOk },
      expected: { published: true, title: expectedTitle },
      actual: { published: d.published, video_status: videoStatus || null, title: actualTitle },
      issues,
    };
  } catch (e) {
    return {
      checked_at: checkedAt,
      ok: false,
      checks: { exists: false, published_ok: false, title_ok: false },
      expected: { published: true, title: expectedTitle },
      actual: null,
      issues: ['error verifikasi FB: ' + String((e && e.message) || e).slice(0, 160)],
    };
  }
}

async function verifyPostedJob(job) {
  if (!job || !job.result || !job.result.post_id) {
    return { checked_at: new Date().toISOString(), ok: false, issues: ['post_id tidak tersedia'] };
  }
  const dest = getDestination(job.target);
  const isFb = dest ? dest.platform === 'facebook' : String(job.target || '').startsWith('fb-');
  if (isFb) return verifyFacebookPost(job.result.post_id, job);
  return verifyYouTubePost(job.result.post_id, job.target, job);
}

// ---- Monitor Kesehatan Token (YT Testing Mode 7 hari & FB Page) ----
const YT_TESTING_TTL_DAYS = 7;
const YT_WARN_BEFORE_DAYS = 2;

async function getTokenHealthReport(liveCheck) {
  const dests = listDestinations(false);
  const now = Date.now();
  const items = [];
  for (const d of dests) {
    const hasToken = !!CFG[d.env_token_key] || (d.platform === 'blogger' && !!CFG.BLOGGER_REFRESH_TOKEN);
    const updatedAt = d.token_updated_at || null;
    const entry = {
      id: d.id,
      name: d.name,
      platform: d.platform,
      env_token_key: d.env_token_key,
      blog_id: d.platform === 'blogger' ? (d.blog_id || CFG.BLOGGER_BLOG_ID || '') : undefined,
      has_token: hasToken,
      token_updated_at: updatedAt,
      status: hasToken ? 'ok' : 'missing',
      age_days: null,
      days_left: null,
      message: hasToken ? 'Token tersedia' : (d.env_token_key + ' belum diset'),
      live_ok: null,
    };

    if (d.platform === 'youtube' || d.platform === 'blogger') {
      const platLbl = d.platform === 'blogger' ? 'Blogger' : 'YT';
      if (!hasToken) {
        entry.status = 'missing';
        entry.message = d.platform === 'blogger'
          ? (d.env_token_key + ' belum diset — klik Re-auth 1-Klik dan login akun pemilik blog (yogihermawan1710@gmail.com).')
          : (d.env_token_key + ' belum diset');
      } else if (updatedAt) {
        const ageMs = Math.max(0, now - new Date(updatedAt).getTime());
        const ageDays = Number((ageMs / 86400000).toFixed(1));
        const daysLeft = Number((YT_TESTING_TTL_DAYS - ageDays).toFixed(1));
        entry.age_days = ageDays;
        entry.days_left = Math.max(0, daysLeft);
        if (daysLeft <= 0) {
          entry.status = 'expired';
          entry.message = 'Refresh token ' + platLbl + ' berumur ' + ageDays + ' hari (melewati batas 7 hari Google Testing) — segera Re-auth!';
        } else if (daysLeft <= YT_WARN_BEFORE_DAYS) {
          entry.status = 'warning';
          entry.message = 'Refresh token ' + platLbl + ' akan kedaluwarsa dalam ~' + entry.days_left + ' hari (umur ' + ageDays + '/7 hari) — segera Re-auth!';
        } else {
          entry.status = 'ok';
          entry.message = 'Sehat (umur ' + ageDays + ' hari, sisa ~' + entry.days_left + ' hari mode Testing Google)';
        }
      } else {
        entry.status = 'unknown_age';
        entry.message = 'Token ' + platLbl + ' ada, tapi tanggal re-auth terakhir belum tercatat — klik Cek Live atau Re-auth.';
      }
      if (d.platform === 'blogger' && hasToken && !entry.blog_id) {
        entry.message += ' (BLOGGER_BLOG_ID belum ditemukan — jalankan Cek Live / Re-auth untuk discovery)';
      }
      if (liveCheck && hasToken) {
        try {
          if (d.platform === 'blogger') {
            const { clearBloggerAccess, discoverBloggerBlogs } = require('./blogger');
            clearBloggerAccess(d.id);
            const disc = await discoverBloggerBlogs(d.id);
            entry.live_ok = true;
            if (disc.matched_blog && disc.matched_blog.id) entry.blog_id = disc.matched_blog.id;
            if (entry.status === 'expired' || entry.status === 'unknown_age') {
              entry.message += ' (tes live Blogger API: aktif ✓, blog=' + (entry.blog_id || 'belum cocok') + ')';
            }
          } else {
            clearYtAccess(d.id);
            await ytAccessToken(d.id);
            entry.live_ok = true;
            if (entry.status === 'expired' || entry.status === 'unknown_age') {
              entry.message += ' (tes live OAuth: aktif ✓)';
            }
          }
        } catch (e) {
          entry.live_ok = false;
          entry.status = 'expired';
          entry.message = 'Tes live OAuth ' + platLbl + ' GAGAL: ' + String((e && e.message) || e).slice(0, 160);
        }
      }
    } else if (d.platform === 'facebook') {
      if (liveCheck && hasToken) {
        const fbCfg = getFbDestConfig(d.id);
        try {
          const r = await fetchWithTimeout(
            'https://graph.facebook.com/v21.0/' + encodeURIComponent(fbCfg.pageId) + '?fields=id,name&access_token=' + encodeURIComponent(fbCfg.token),
            {}, 12000
          );
          const j = await r.json().catch(() => ({}));
          if (r.ok && j.id) {
            entry.live_ok = true;
            entry.status = 'ok';
            entry.message = 'Token Page aktif ✓ (' + (j.name || j.id) + ')';
          } else {
            entry.live_ok = false;
            entry.status = 'expired';
            entry.message = 'Token Page FB GAGAL: ' + String((j.error && j.error.message) || ('HTTP ' + r.status)).slice(0, 160);
          }
        } catch (e) {
          entry.live_ok = false;
          entry.status = 'warning';
          entry.message = 'Gagal ping Graph API: ' + String((e && e.message) || e).slice(0, 120);
        }
      }
    }
    items.push(entry);
  }
  const alerts = items.filter(i => i.status === 'expired' || i.status === 'warning' || i.status === 'missing');
  return {
    checked_at: new Date().toISOString(),
    live_checked: !!liveCheck,
    yt_testing_ttl_days: YT_TESTING_TTL_DAYS,
    warn_before_days: YT_WARN_BEFORE_DAYS,
    alert_count: alerts.length,
    items,
  };
}

module.exports = {
  getTelegramStatus, telegramApiCall, sendTelegram, notifyTelegramAsync, sendTelegramApprovalRequest,
  agentWebhookEnvKey, getAgentWebhookUrl, sendAgentWebhook, triggerAgentWebhookAsync,
  aiCircuit, getAiModelConfig, listOmniModels, isAiCircuitOpen, getAiCircuitStatus,
  omniChat, callOmniChat,
  resolveYtDest, resolveFbDest, getFbDestConfig,
  ytAccessToken, clearYtAccess, ytAuthUrl, ytExchangeAuthCode,
  postToFacebook, postToYouTube, uploadYtThumbnail, updateYouTubeVideo, deleteYouTubeVideo,
  verifyYouTubePost, verifyFacebookPost, verifyPostedJob,
  getTokenHealthReport,
  fbVideoStats, ytVideoStats, getAnalytics,
  fbListComments, fbReplyComment, ytListComments, ytReplyComment,
};
