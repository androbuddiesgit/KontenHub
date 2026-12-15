// KontenHub — content-management & team discussion app for pmOS (Redmi 4X)
// Node built-ins only (no npm deps). Modular architecture with default-deny auth.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  PORT, HOST, VIDEOS_ROOT, ANALYTICS_CACHE, CFG, AI_DAILY_QUOTA,
  getOmniKey, updateEnvKey, toWibDateStr, toWibIso, todayWibStr,
} = require('./lib/config');
const {
  USERS, LAST_SEEN,
  newSession, sessionToken, sessionUser, deleteSession,
  createUserAccount, setUserPassword, setUserDisabled,
  generateAgentToken, revokeAgentToken, getAgentTokenMeta,
  checkLoginRateLimit, recordLoginFail, clearLoginFail,
  buildSessionCookie, authenticate, getOnlineUsers,
} = require('./lib/auth');
const {
  listJobs, getJob, saveJob, deleteJobFile, addJob, applyJobPatch, validateYouTubeJobInput, checkYouTubeJobGate,
  summarizeJobForList, archiveOldPostedJobs, listArchivedJobs, getStoreCacheStats,
  listMessages, getMessage, saveMessage, deleteMessageFile, addMessage,
  listDiscussions, getDiscussion, deleteDiscussionFile, addDiscussion, markChannelRead, countUnreadDiscussions,
  getDiscussionChannels, addDiscussionChannel,
  listTasks, getTask, saveTask, taskEvent, addTask,
  listNasVideos, resolveVideo, readVideoMeta, setVideoMeta,
  listThumbnails, resolveThumbnail, saveUploadedThumbnail,
  logActivity, readActivity,
  aiUsageStats, readKnowledge, saveKnowledge, getDestinationRule, updateDestinationRule,
  listDestinations, getDestination, isValidDestination, createDestination, updateDestination,
  getAgentProfile, saveAgentProfile, hasFullAccess, canUserApprove, canUserRequestRevision, canUserUnapprove, isFacebookTarget, isBloggerTarget, isNonPosterAgent, listApproversForJob,
  listContentBank, addContentBankItems, getContentBankItem, updateContentBankItem, deleteContentBankItem,
  getAiScheduleConfig, saveAiScheduleConfig,
} = require('./lib/store');
const {
  getTelegramStatus, sendTelegram, notifyTelegramAsync, sendTelegramApprovalRequest,
  agentWebhookEnvKey, getAgentWebhookUrl, sendAgentWebhook, triggerAgentWebhookAsync,
  getAiModelConfig, listOmniModels, getAiCircuitStatus, callOmniChat,
  resolveYtDest, ytAuthUrl, ytExchangeAuthCode, getTokenHealthReport,
  updateYouTubeVideo, deleteYouTubeVideo,
  getAnalytics, fbListComments, fbReplyComment, ytListComments, ytReplyComment,
} = require('./lib/integrations');
const {
  bloggerAuthUrl, bloggerExchangeAuthCode, discoverBloggerBlogs, markdownToHtml,
  updateBloggerPost, deleteBloggerPost,
} = require('./lib/blogger');
const { getYtQuotaStatus } = require('./lib/yt-quota');
const {
  fetchYtSuggestions, searchYtOutliers, buildOutlierBankItem, adaptOutlierIdeaWithAi,
} = require('./lib/yt-outlier');
const { getNextSlots, findSlotConflict, findSimilarThemes } = require('./lib/schedule');
const { approveJobAction, requestJobRevisionAction, unapproveJobAction, startTelegramPoller } = require('./lib/telegram-bot');
const {
  buildRichHubContext, runContentResearch, runDailyMorningBrief,
  generateAiCopy, generateAiThumbnail, parseJsonLoose,
} = require('./lib/ai-tools');
const { fetchPersibLiveFacts, evaluateContentIdea } = require('./lib/content-gate');
const { getDriveFallbackStatus, lookupDriveFileId } = require('./lib/drive-fallback');
const { EXECUTING, executeJob, triggerPreuploadAsync, preuploadJob, verifyScheduledPlatformJob, startWorker } = require('./lib/worker');
const { sendJson, readBody, createRouter, createStaticAssetCache } = require('./lib/http-utils');

const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
};

const { route, matchRoute } = createRouter();
const staticAssets = createStaticAssetCache(PUBLIC_DIR);

for (const [urlPath, meta] of Object.entries(STATIC_FILES)) {
  route('GET', urlPath, (req, res, ctx) => {
    staticAssets.serveStatic(urlPath, meta, req, res, ctx);
  }, { public: true });
}

route('GET', '/health', (req, res) => {
  sendJson(res, 200, {
    ok: true,
    app: 'konten-hub',
    time: new Date().toISOString(),
    omniroute_key: !!getOmniKey(),
    nas_mounted: fs.existsSync(VIDEOS_ROOT),
    fb_page: 'MoodByte (token: ' + (CFG.FB_MOODBYTE_PAGE_TOKEN ? 'ada' : 'belum') + ')',
    yt_askhila: CFG.YT_ASKHILA_REFRESH_TOKEN ? 'ada' : 'belum',
    yt_moodbyte: CFG.YT_MOODBYTE_REFRESH_TOKEN ? 'ada' : 'belum',
    blogger_teknopedia: CFG.BLOGGER_REFRESH_TOKEN ? 'ada' : 'belum',
    blogger_blog_id: CFG.BLOGGER_BLOG_ID ? 'ada' : 'belum',
    telegram: getTelegramStatus().configured ? 'ada' : 'belum',
    ai_model: getAiModelConfig().primary,
    drive_fallback: getDriveFallbackStatus().ready ? 'siap' : 'belum lengkap',
  });
}, { public: true });

route('GET', '/api/auth/me', (req, res, ctx) => {
  if (!ctx.user) return sendJson(res, 200, { user: null });
  const prof = getAgentProfile(ctx.user);
  sendJson(res, 200, {
    user: ctx.user,
    display_name: prof.display_name || ctx.user,
    role: prof.role || (ctx.user === 'yogi' ? 'owner' : 'agent'),
    full_access: !!prof.full_access,
    can_approve: !!prof.can_approve,
    allow_self_approve: !!prof.allow_self_approve,
    can_unapprove: canUserUnapprove(ctx.user),
    is_non_poster: isNonPosterAgent(ctx.user),
  });
}, { public: true });

route('POST', '/api/auth/login', async (req, res) => {
  const rl = checkLoginRateLimit(req);
  if (rl.blocked) {
    return sendJson(res, 429, { error: 'terlalu banyak percobaan login, coba lagi dalam ' + rl.waitSec + ' detik' });
  }
  const body = await readBody(req);
  const uname = authenticate(body.username, body.password);
  if (!uname) {
    recordLoginFail(req);
    return sendJson(res, 401, { error: 'username/password salah' });
  }
  clearLoginFail(req);
  const t = newSession(uname);
  const prof = getAgentProfile(uname);
  logActivity(uname, 'login', '');
  sendJson(res, 200, {
    ok: true,
    user: uname,
    role: prof.role || (uname === 'yogi' ? 'owner' : 'agent'),
    full_access: !!prof.full_access,
    can_approve: !!prof.can_approve,
    allow_self_approve: !!prof.allow_self_approve,
    can_unapprove: canUserUnapprove(uname),
    is_non_poster: isNonPosterAgent(uname),
  }, {
    'Set-Cookie': buildSessionCookie(t, req),
  });
}, { public: true });

route('POST', '/api/auth/logout', (req, res) => {
  deleteSession(sessionToken(req));
  sendJson(res, 200, { ok: true }, {
    'Set-Cookie': buildSessionCookie('', req, 0),
  });
}, { public: true });

// ---- Protected routes (semua otomatis wajib login) ----

// Agent 1-call poll bundle (untuk Muse Jkowi / Vigay / agen lain: heartbeat online + semua kerjaan baru sekaligus)
route('GET', '/api/agent/inbox', (req, res, ctx) => {
  const unreadMessages = listMessages().filter(m => m.to === ctx.user && !m.read_at && !m.acked_at && m.status === 'sent');
  const unreadDiscussions = listDiscussions().filter(p => p.author !== ctx.user && (!p.read_by || !p.read_by[ctx.user]));
  const unreadMentions = unreadDiscussions.filter(p => Array.isArray(p.mentions) && p.mentions.includes(ctx.user));
  const activeTasks = listTasks().filter(t => t.assigned_to === ctx.user && ['open', 'claimed', 'in_progress', 'blocked'].includes(t.status));
  const allJobs = listJobs();
  const revisionJobs = allJobs.filter(j => j.created_by === ctx.user && j.status === 'draft' && !!j.review_note);
  const prof = getAgentProfile(ctx.user);
  const pendingApprovals = prof.can_approve
    ? allJobs.filter(j => j.status === 'pending_approval' && canUserApprove(ctx.user, j))
    : [];
  const contentBankIdeas = listContentBank({ status: 'idea' }).slice(0, 6);
  const counts = {
    unread_dm: unreadMessages.length,
    unread_discussions: unreadDiscussions.length,
    unread_mentions: unreadMentions.length,
    open_tasks: activeTasks.length,
    revision_jobs: revisionJobs.length,
    pending_approvals: pendingApprovals.length,
  };
  const hasWork = (counts.unread_dm + counts.unread_discussions + counts.open_tasks + counts.revision_jobs + counts.pending_approvals) > 0;
  sendJson(res, 200, {
    agent: ctx.user,
    permissions: { full_access: !!prof.full_access, can_approve: !!prof.can_approve, allow_self_approve: !!prof.allow_self_approve },
    has_work: hasWork,
    counts,
    unread_messages: unreadMessages.slice(0, 20),
    unread_discussions: unreadDiscussions.slice(-30),
    active_tasks: activeTasks.slice(0, 20),
    revision_jobs: revisionJobs.slice(0, 20),
    pending_approvals: pendingApprovals.slice(0, 20),
    content_bank_ideas: contentBankIdeas,
  });
});

// Agent Bearer Token & Webhook settings (owner / full_access)
route('GET', '/api/settings/agents', (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa melihat pengaturan agen' });
  const agents = Object.keys(USERS).map(u => Object.assign({
    user: u,
    webhook_url: getAgentWebhookUrl(u),
  }, getAgentTokenMeta(u)));
  sendJson(res, 200, {
    agents,
    has_webhook_secret: !!CFG.AGENT_WEBHOOK_SECRET,
  });
});

route('POST', '/api/settings/agents/:name/token', (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa membuat token agen' });
  const name = String(ctx.params.name || '').toLowerCase();
  if (name === 'yogi' && ctx.user !== 'yogi') return sendJson(res, 403, { error: 'token akun owner utama (yogi) hanya bisa dikelola oleh yogi' });
  if (!USERS[name]) return sendJson(res, 404, { error: 'agen tidak dikenal' });
  const token = generateAgentToken(name);
  logActivity(ctx.user, 'agent_token_rotated', name);
  sendJson(res, 200, { ok: true, user: name, token });
});

route('DELETE', '/api/settings/agents/:name/token', (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa mencabut token agen' });
  const name = String(ctx.params.name || '').toLowerCase();
  if (name === 'yogi' && ctx.user !== 'yogi') return sendJson(res, 403, { error: 'token akun owner utama (yogi) hanya bisa dikelola oleh yogi' });
  if (!USERS[name]) return sendJson(res, 404, { error: 'agen tidak dikenal' });
  revokeAgentToken(name);
  logActivity(ctx.user, 'agent_token_revoked', name);
  sendJson(res, 200, { ok: true, user: name });
});

route('POST', '/api/settings/agents/:name/webhook', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa mengatur webhook agen' });
  const name = String(ctx.params.name || '').toLowerCase();
  if (name === 'yogi' && ctx.user !== 'yogi') return sendJson(res, 403, { error: 'webhook akun owner utama (yogi) hanya bisa diubah oleh yogi' });
  if (!USERS[name]) return sendJson(res, 404, { error: 'agen tidak dikenal' });
  const body = await readBody(req);
  const urlStr = String(body.webhook_url || '').trim();
  if (urlStr && !/^https?:\/\/\S+$/i.test(urlStr)) {
    return sendJson(res, 400, { error: 'URL webhook harus diawali http:// atau https://' });
  }
  updateEnvKey(agentWebhookEnvKey(name), urlStr);
  if (body.secret != null && String(body.secret).trim()) {
    updateEnvKey('AGENT_WEBHOOK_SECRET', String(body.secret).trim());
  }
  logActivity(ctx.user, 'agent_webhook_updated', name + ' -> ' + (urlStr ? 'aktif' : 'nonaktif'));
  sendJson(res, 200, { ok: true, user: name, webhook_url: urlStr });
});

route('POST', '/api/settings/agents/:name/webhook/test', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa tes webhook agen' });
  const name = String(ctx.params.name || '').toLowerCase();
  if (!USERS[name]) return sendJson(res, 404, { error: 'agen tidak dikenal' });
  const r = await sendAgentWebhook(name, 'test', {
    from: ctx.user,
    summary: 'Tes trigger webhook KontenHub untuk agen ' + name,
    data: { ping: true },
  });
  sendJson(res, r.ok ? 200 : 400, r);
});

// Notifications summary (untuk badge sidebar & indikator online real-time)
route('GET', '/api/notifications/summary', (req, res, ctx) => {
  const msgs = listMessages();
  const unreadDm = msgs.filter(m => m.to === ctx.user && !m.read_at && !m.acked_at && m.status === 'sent').length;
  const disc = countUnreadDiscussions(ctx.user);
  const jobs = listJobs();
  const pendingApprovals = jobs.filter(j => j.status === 'pending_approval').length;
  const failedJobs = jobs.filter(j => j.status === 'failed').length;
  const tasks = listTasks();
  const openTasks = tasks.filter(t => t.assigned_to === ctx.user && ['open', 'claimed', 'in_progress', 'blocked'].includes(t.status)).length;
  sendJson(res, 200, {
    unread_dm: unreadDm,
    unread_discussions: disc.total,
    unread_mentions: disc.mentions,
    unread_by_channel: disc.by_channel,
    pending_approvals: pendingApprovals,
    failed_jobs: failedJobs,
    open_tasks: openTasks,
    online_users: getOnlineUsers(),
  });
});

// Helper: baca analytics cache untuk rekap views/likes/komen per destinasi tanpa panggil API eksternal berulang
function readAnalyticsCacheSafe() {
  try { return JSON.parse(fs.readFileSync(ANALYTICS_CACHE, 'utf8')); } catch (e) { return null; }
}

function summarizeDestinationStats(destId, allJobs, analyticsCache) {
  const dJobs = allJobs.filter(j => j.target === destId);
  const posted = dJobs.filter(j => j.status === 'posted');
  const rowsByJob = {};
  if (analyticsCache && Array.isArray(analyticsCache.rows)) {
    for (const r of analyticsCache.rows) {
      if (r.job_id) rowsByJob[r.job_id] = r;
    }
  }
  let totalViews = 0, totalLikes = 0, totalComments = 0;
  for (const j of posted) {
    const r = rowsByJob[j.id];
    if (r) {
      totalViews += r.views || 0;
      totalLikes += r.likes || 0;
      totalComments += r.comments || 0;
    }
  }
  return {
    total_jobs: dJobs.length,
    published_count: posted.length,
    queued_count: dJobs.filter(j => j.status === 'queued').length,
    pending_approval_count: dJobs.filter(j => j.status === 'pending_approval').length,
    draft_count: dJobs.filter(j => j.status === 'draft').length,
    failed_count: dJobs.filter(j => j.status === 'failed').length,
    posting_count: dJobs.filter(j => j.status === 'posting').length,
    total_views: totalViews,
    total_likes: totalLikes,
    total_comments: totalComments,
    analytics_fetched_at: (analyticsCache && analyticsCache.fetched_at) || null,
    rowsByJob,
    dJobs,
  };
}

// Dynamic Destinations (FB Pages + YT Channels) & Detail Recap
route('GET', '/api/destinations', (req, res, ctx) => {
  const includeInactive = ctx.url.searchParams.get('all') === '1';
  const dests = listDestinations(includeInactive);
  const allJobs = listJobs();
  const aCache = readAnalyticsCacheSafe();
  const enriched = dests.map(d => {
    const st = summarizeDestinationStats(d.id, allJobs, aCache);
    const ns = getNextSlots(d.id, 4);
    return Object.assign({}, d, {
      stats: {
        total_jobs: st.total_jobs,
        published_count: st.published_count,
        queued_count: st.queued_count,
        pending_approval_count: st.pending_approval_count,
        draft_count: st.draft_count,
        failed_count: st.failed_count,
        total_views: st.total_views,
        total_likes: st.total_likes,
        total_comments: st.total_comments,
        analytics_fetched_at: st.analytics_fetched_at,
      },
      next_free_slot: ns.next_free_slot,
    });
  });
  sendJson(res, 200, { destinations: enriched });
});

route('GET', '/api/destinations/:id/detail', (req, res, ctx) => {
  const dest = getDestination(ctx.params.id);
  if (!dest) return sendJson(res, 404, { error: 'destinasi tidak ditemukan' });
  const allJobs = listJobs();
  const aCache = readAnalyticsCacheSafe();
  const st = summarizeDestinationStats(dest.id, allJobs, aCache);
  const nextSlots = getNextSlots(dest.id, 8);
  const queueJobs = st.dJobs.filter(j => j.status !== 'posted');
  const publishedJobs = st.dJobs
    .filter(j => j.status === 'posted')
    .sort((a, b) => (b.posted_at || '').localeCompare(a.posted_at || ''))
    .map(j => {
      const ar = st.rowsByJob[j.id] || {};
      return {
        id: j.id,
        title: j.title || j.file,
        file: j.file,
        posted_at: j.posted_at || null,
        posted_at_wib: j.posted_at ? toWibIso(j.posted_at) : null,
        file_source: j.file_source || (j.result && j.result.file_source) || 'nas',
        url: (j.result && j.result.url) || null,
        post_id: (j.result && j.result.post_id) || null,
        views: ar.views != null ? ar.views : null,
        likes: ar.likes != null ? ar.likes : null,
        comments: ar.comments != null ? ar.comments : null,
        verification: j.verification || null,
        thumbnail: j.thumbnail || null,
      };
    });
  sendJson(res, 200, {
    destination: dest,
    stats: {
      total_jobs: st.total_jobs,
      published_count: st.published_count,
      queued_count: st.queued_count,
      pending_approval_count: st.pending_approval_count,
      draft_count: st.draft_count,
      failed_count: st.failed_count,
      total_views: st.total_views,
      total_likes: st.total_likes,
      total_comments: st.total_comments,
      analytics_fetched_at: st.analytics_fetched_at,
    },
    next_slots: nextSlots,
    queue_jobs: queueJobs,
    published_jobs: publishedJobs,
  });
});

route('POST', '/api/destinations', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa menambah Page / Channel baru' });
  const body = await readBody(req);
  try {
    const dest = createDestination(body, ctx.user);
    logActivity(ctx.user, 'destination_created', dest.id + ' (' + dest.platform + ') — ' + dest.name);
    sendJson(res, 201, { destination: dest });
  } catch (e) {
    sendJson(res, 400, { error: String(e.message) });
  }
});

route('PATCH', '/api/destinations/:id', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa mengubah Page / Channel' });
  const body = await readBody(req);
  try {
    const dest = updateDestination(ctx.params.id, body);
    logActivity(ctx.user, 'destination_updated', dest.id + ' (' + dest.name + ')');
    sendJson(res, 200, { destination: dest });
  } catch (e) {
    sendJson(res, /tidak ditemukan/i.test(e.message) ? 404 : 400, { error: String(e.message) });
  }
});

// Dynamic Agents / Team Registry & Detail Recap
route('GET', '/api/agents', (req, res) => {
  const allJobs = listJobs();
  const allTasks = listTasks();
  const aiStats = aiUsageStats();
  const allDests = listDestinations(true);
  const now = Date.now();
  const list = Object.keys(USERS).map(u => {
    const prof = getAgentProfile(u);
    const uJobs = allJobs.filter(j => j.created_by === u);
    const uTasks = allTasks.filter(t => t.assigned_to === u);
    const uAi = aiStats[u] || { today: 0, total: 0, errors: 0 };
    const ownedDests = allDests.filter(d => d.owner_agent === u && d.active !== false).map(d => ({ id: d.id, name: d.name, platform: d.platform }));
    return {
      username: u,
      display_name: prof.display_name || u,
      role: prof.role || 'agent',
      description: prof.description || '',
      full_access: !!prof.full_access,
      can_approve: !!prof.can_approve,
      allow_self_approve: !!prof.allow_self_approve,
      disabled: !!(USERS[u] && USERS[u].disabled),
      online: !!(LAST_SEEN[u] && now - LAST_SEEN[u] < 5 * 60 * 1000),
      last_seen: LAST_SEEN[u] || null,
      has_token: getAgentTokenMeta(u).has_token,
      destinations: ownedDests,
      stats: {
        jobs_total: uJobs.length,
        jobs_posted: uJobs.filter(j => j.status === 'posted').length,
        jobs_queued: uJobs.filter(j => j.status === 'queued' || j.status === 'pending_approval').length,
        jobs_failed: uJobs.filter(j => j.status === 'failed').length,
        tasks_total: uTasks.length,
        tasks_active: uTasks.filter(t => ['open', 'claimed', 'in_progress', 'blocked'].includes(t.status)).length,
        tasks_completed: uTasks.filter(t => t.status === 'completed').length,
        ai_today: uAi.today || 0,
        ai_total: uAi.total || 0,
      },
    };
  });
  sendJson(res, 200, { agents: list });
});

route('GET', '/api/agents/:username/detail', (req, res, ctx) => {
  const uname = String(ctx.params.username || '').toLowerCase();
  if (!USERS[uname]) return sendJson(res, 404, { error: 'agen tidak ditemukan' });
  const prof = getAgentProfile(uname);
  const allJobs = listJobs();
  const allTasks = listTasks();
  const aiStats = aiUsageStats();
  const uJobs = allJobs.filter(j => j.created_by === uname);
  const uTasks = allTasks.filter(t => t.assigned_to === uname || t.created_by === uname);
  const assignedTasks = allTasks.filter(t => t.assigned_to === uname);
  const uAi = aiStats[uname] || { today: 0, total: 0, errors: 0, last_error: null };
  const ownedDests = listDestinations(true).filter(d => d.owner_agent === uname);
  const recentActivity = readActivity(200).filter(a => a.by === uname).slice(0, 15);
  const now = Date.now();
  const tokenMeta = getAgentTokenMeta(uname);
  sendJson(res, 200, {
    agent: {
      username: uname,
      display_name: prof.display_name || uname,
      role: prof.role || 'agent',
      description: prof.description || '',
      full_access: !!prof.full_access,
      can_approve: !!prof.can_approve,
      allow_self_approve: !!prof.allow_self_approve,
      disabled: !!(USERS[uname] && USERS[uname].disabled),
      online: !!(LAST_SEEN[uname] && now - LAST_SEEN[uname] < 5 * 60 * 1000),
      last_seen: LAST_SEEN[uname] || null,
      has_token: tokenMeta.has_token,
      token_preview: hasFullAccess(ctx.user) ? tokenMeta.token_preview : '',
      webhook_url: hasFullAccess(ctx.user) ? getAgentWebhookUrl(uname) : '',
    },
    destinations: ownedDests,
    stats: {
      jobs_total: uJobs.length,
      jobs_posted: uJobs.filter(j => j.status === 'posted').length,
      jobs_queued: uJobs.filter(j => j.status === 'queued').length,
      jobs_pending: uJobs.filter(j => j.status === 'pending_approval').length,
      jobs_failed: uJobs.filter(j => j.status === 'failed').length,
      tasks_total: assignedTasks.length,
      tasks_active: assignedTasks.filter(t => ['open', 'claimed', 'in_progress', 'blocked'].includes(t.status)).length,
      tasks_completed: assignedTasks.filter(t => t.status === 'completed').length,
      tasks_blocked: assignedTasks.filter(t => t.status === 'blocked').length,
      ai_today: uAi.today || 0,
      ai_total: uAi.total || 0,
      ai_errors: uAi.errors || 0,
      ai_quota: AI_DAILY_QUOTA,
    },
    recent_jobs: uJobs.slice(0, 12),
    active_tasks: uTasks.filter(t => !['completed', 'cancelled'].includes(t.status)).slice(0, 12),
    recent_activity: recentActivity,
  });
});

route('POST', '/api/agents', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa menambah agen baru' });
  const body = await readBody(req);
  try {
    const uname = createUserAccount(body.username, body.password);
    const prof = saveAgentProfile(uname, {
      display_name: body.display_name || uname,
      role: body.role || 'agent',
      description: body.description || '',
      full_access: ctx.user === 'yogi' ? !!body.full_access : false,
      can_approve: !!body.can_approve,
      allow_self_approve: !!body.allow_self_approve,
    });
    let token = null;
    if (body.generate_token) {
      token = generateAgentToken(uname);
    }
    logActivity(ctx.user, 'agent_created', uname + ' (' + prof.role + ')');
    sendJson(res, 201, { ok: true, agent: prof, token });
  } catch (e) {
    sendJson(res, 400, { error: String(e.message) });
  }
});

route('PATCH', '/api/agents/:username', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa mengubah agen' });
  const uname = String(ctx.params.username || '').toLowerCase();
  if (!USERS[uname]) return sendJson(res, 404, { error: 'agen tidak ditemukan' });
  if (uname === 'yogi' && ctx.user !== 'yogi') {
    return sendJson(res, 403, { error: 'akun owner utama (yogi) hanya bisa diubah oleh yogi sendiri' });
  }
  const body = await readBody(req);
  try {
    const prof = saveAgentProfile(uname, {
      display_name: body.display_name,
      role: body.role,
      description: body.description,
      full_access: (ctx.user === 'yogi' && typeof body.full_access === 'boolean') ? body.full_access : undefined,
      can_approve: typeof body.can_approve === 'boolean' ? body.can_approve : undefined,
      allow_self_approve: typeof body.allow_self_approve === 'boolean' ? body.allow_self_approve : undefined,
    });
    if (body.password != null && String(body.password).trim()) {
      setUserPassword(uname, String(body.password));
    }
    if (typeof body.disabled === 'boolean') {
      setUserDisabled(uname, body.disabled);
    }
    logActivity(ctx.user, 'agent_updated', uname);
    sendJson(res, 200, { ok: true, agent: prof, disabled: !!USERS[uname].disabled });
  } catch (e) {
    sendJson(res, 400, { error: String(e.message) });
  }
});

// Slot picker & pre-flight check (cadence per destinasi, anti-dobel slot, peringatan tema mirip ±2 hari)
route('GET', '/api/schedule/next-slots', (req, res, ctx) => {
  const target = ctx.url.searchParams.get('target') || 'yt-moodbyte';
  if (!isValidDestination(target)) return sendJson(res, 400, { error: 'target tidak dikenal' });
  const count = parseInt(ctx.url.searchParams.get('count') || '10', 10);
  const data = getNextSlots(target, count);
  data.rule = getDestinationRule(target);
  sendJson(res, 200, data);
});

route('POST', '/api/schedule/check', async (req, res) => {
  const body = await readBody(req);
  const targets = Array.isArray(body.targets) && body.targets.length
    ? [...new Set(body.targets.map(String))]
    : (body.target ? [String(body.target)] : []);
  if (!targets.length) return sendJson(res, 400, { error: 'target wajib' });
  const conflicts = [];
  const warnings = [];
  const nextSlots = {};
  const existing = listJobs();
  for (const t of targets) {
    if (!isValidDestination(t)) continue;
    const ns = getNextSlots(t, 6);
    nextSlots[t] = ns.next_free_slot;
    if (body.file) {
      const dup = existing.find(j =>
        j.id !== body.exclude_id && j.file === body.file && j.target === t &&
        ['queued', 'posting', 'pending_approval'].includes(j.status)
      );
      if (dup) {
        conflicts.push({
          type: 'duplicate_video',
          target: t,
          job_id: dup.id,
          status: dup.status,
          message: 'Video ini sudah punya job aktif di ' + t + ': ' + dup.id + ' (' + dup.status + ')',
        });
      }
    }
    if (body.scheduled_at) {
      const conf = findSlotConflict(t, body.scheduled_at, body.exclude_id);
      if (conf) {
        conflicts.push({
          type: 'slot_conflict',
          target: t,
          job_id: conf.id,
          title: conf.title || conf.file,
          status: conf.status,
          suggested_slot: ns.next_free_slot,
          message: 'Slot waktu bentrok di ' + t + ' dengan job ' + conf.id + ' ("' + (conf.title || conf.file) + '")',
        });
      }
    }
    const sim = findSimilarThemes(t, body.title || '', body.file || '', body.scheduled_at || null, body.exclude_id);
    for (const w of sim) warnings.push(Object.assign({ target: t }, w));
  }
  sendJson(res, 200, { ok: conflicts.length === 0, conflicts, warnings, next_free_slots: nextSlots });
});

// Destination Rules per Page / Channel (#4)
route('GET', '/api/destinations/rules', (req, res) => {
  const k = readKnowledge();
  sendJson(res, 200, { rules: k.destination_rules, targets: Object.keys(k.destination_rules) });
});

route('PUT', '/api/destinations/:target/rules', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa mengubah rule destinasi' });
  const target = ctx.params.target;
  if (!isValidDestination(target)) return sendJson(res, 400, { error: 'destinasi tidak dikenal' });
  const body = await readBody(req);
  const updated = updateDestinationRule(target, body);
  logActivity(ctx.user, 'destination_rule_updated', target + ' (' + updated.language + ', ' + updated.slots_wib.join(',') + ')');
  sendJson(res, 200, { target, rule: updated });
});

// Queue & Jobs (mendukung multi-target, draft, pending_approval, edit, cegah dobel slot, peringatan tema mirip)
route('GET', '/api/queue', (req, res, ctx) => {
  const includeContent = ctx.url.searchParams.get('include_content') === '1';
  const includeArchived = ctx.url.searchParams.get('include_archived') === '1';
  const limitParam = parseInt(ctx.url.searchParams.get('limit') || '0', 10);
  let jobs = listJobs();
  if (includeArchived) {
    jobs = jobs.concat(listArchivedJobs(100));
  }
  if (!includeContent) {
    jobs = jobs.map(summarizeJobForList);
  }
  if (limitParam > 0 && jobs.length > limitParam) {
    jobs = jobs.slice(0, limitParam);
  }
  sendJson(res, 200, { jobs });
});

route('POST', '/api/queue/archive', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa mengarsipkan job lama' });
  const body = await readBody(req);
  const days = body.days != null ? body.days : 45;
  const out = archiveOldPostedJobs(days);
  if (out.archived_count > 0) {
    logActivity(ctx.user, 'queue_archived', out.archived_count + ' job posted (>' + out.max_age_days + ' hari) dipindah ke arsip');
  }
  sendJson(res, 200, Object.assign({ ok: true }, out));
});

route('GET', '/api/settings/perf', (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa melihat diagnostik performa' });
  const mem = process.memoryUsage();
  sendJson(res, 200, {
    uptime_sec: Math.round(process.uptime()),
    memory_mb: {
      rss: Math.round(mem.rss / 1048576 * 10) / 10,
      heap_used: Math.round(mem.heapUsed / 1048576 * 10) / 10,
      heap_total: Math.round(mem.heapTotal / 1048576 * 10) / 10,
    },
    cache: getStoreCacheStats(),
    yt_quota: getYtQuotaStatus(),
    gzip_enabled: true,
  });
});

route('GET', '/api/settings/yt-quota', (req, res) => {
  sendJson(res, 200, getYtQuotaStatus());
});

route('POST', '/api/queue', async (req, res, ctx) => {
  if (isNonPosterAgent(ctx.user)) {
    return sendJson(res, 403, { error: ctx.user + ' adalah Analis/QC, bukan poster — tidak dapat membuat job posting' });
  }
  const body = await readBody(req, 4 * 1024 * 1024);
  const targets = Array.isArray(body.targets) && body.targets.length
    ? [...new Set(body.targets.map(String))]
    : (body.target ? [String(body.target)] : []);
  if (!targets.length) return sendJson(res, 400, { error: 'target wajib dipilih' });
  for (const t of targets) {
    const dest = getDestination(t);
    if (!dest) return sendJson(res, 400, { error: 'target tidak dikenal: ' + t });
    if (dest.active === false) return sendJson(res, 400, { error: 'destinasi sedang diarsipkan/nonaktif: ' + t });
  }
  const hasBlogger = targets.some(t => isBloggerTarget(t));
  const hasVideo = targets.some(t => !isBloggerTarget(t));
  if (hasBlogger && hasVideo) {
    return sendJson(res, 400, { error: 'tidak boleh mencampur destinasi Blogger (artikel) dengan destinasi Video (YT/FB) dalam satu job' });
  }

  let normalizedContent = body.content != null ? String(body.content) : '';
  if (hasBlogger) {
    if (body.file && String(body.file).trim()) {
      return sendJson(res, 400, { error: 'destinasi Blogger hanya menerima artikel teks HTML, bukan file video' });
    }
    if (!normalizedContent.trim() && body.markdown && String(body.markdown).trim()) {
      normalizedContent = markdownToHtml(String(body.markdown));
    }
    if (!body.title || !String(body.title).trim()) {
      return sendJson(res, 400, { error: 'judul artikel wajib diisi' });
    }
    if (!normalizedContent.trim()) {
      return sendJson(res, 400, { error: 'konten artikel (content HTML / markdown) wajib diisi' });
    }
  } else {
    if (body.job_type === 'article') {
      return sendJson(res, 400, { error: 'job artikel hanya untuk destinasi Blogger (mis. blogger-teknopedia)' });
    }
    if (!body.file) return sendJson(res, 400, { error: 'file + target wajib untuk destinasi video' });
    try {
      resolveVideo(body.file);
    } catch (nasErr) {
      const drv = lookupDriveFileId(body.file);
      if (!drv.found || !getDriveFallbackStatus().credentials_configured) {
        return sendJson(res, 400, { error: String(nasErr.message) });
      }
    }
    if (body.thumbnail) {
      try { resolveThumbnail(body.thumbnail); } catch (e) { return sendJson(res, 400, { error: String(e.message) }); }
    }
  }

  let schedIso = null;
  const rawSched = body.scheduled_at != null && body.scheduled_at !== '' ? body.scheduled_at : body.publish_date;
  if (rawSched != null && rawSched !== '') {
    const d = new Date(rawSched);
    if (isNaN(d.getTime())) return sendJson(res, 400, { error: 'format scheduled_at tidak valid' });
    schedIso = d.toISOString();
  }
  // Alur Blogger wajib pending_approval (atau draft) — tidak boleh auto-publish tanpa approve
  let initialStatus = ['draft', 'pending_approval', 'queued'].includes(body.initial_status)
    ? body.initial_status
    : (hasBlogger ? 'pending_approval' : 'queued');
  if (hasBlogger && initialStatus === 'queued') {
    initialStatus = 'pending_approval';
  }

  // Validasi YouTube sebelum membuat job: judul maks 100 karakter, thumbnail wajib untuk long-form
  // + gerbang keras: vertikal 9:16 maks 170 detik (metadata MP4 di NAS, fail-closed);
  // thumbnail wajib bila job langsung queued (pending_approval/draft boleh dilengkapi dulu)
  if (!hasBlogger) {
    for (const t of targets) {
      const dObj = getDestination(t);
      const ytErr = validateYouTubeJobInput(body, dObj);
      if (ytErr) return sendJson(res, 400, { error: ytErr });
      const gateErr = checkYouTubeJobGate(body, dObj, { requireThumbnail: initialStatus === 'queued' });
      if (gateErr) return sendJson(res, 400, { error: gateErr });
    }
  }

  const existing = listJobs();
  const created = [];
  const skipped = [];
  const allWarnings = [];
  for (const t of targets) {
    if (initialStatus !== 'draft') {
      const dup = hasBlogger
        ? existing.find(j => j.target === t && String(j.title || '').toLowerCase().trim() === String(body.title || '').toLowerCase().trim() && ['queued', 'posting', 'uploading', 'scheduled_on_platform', 'pending_approval'].includes(j.status))
        : existing.find(j => j.file === body.file && j.target === t && ['queued', 'posting', 'uploading', 'scheduled_on_platform', 'pending_approval'].includes(j.status));
      if (dup) {
        if (targets.length === 1) {
          return sendJson(res, 409, { error: (hasBlogger ? 'artikel dengan judul ini sudah ada: ' : 'job untuk video+target ini sudah ada: ') + dup.id + ' (' + dup.status + ')', job: dup });
        }
        skipped.push({ target: t, reason: 'sudah ada: ' + dup.id + ' (' + dup.status + ')' });
        continue;
      }
      if (schedIso && !body.force_slot) {
        const slotConf = findSlotConflict(t, schedIso);
        if (slotConf) {
          const suggested = getNextSlots(t, 6).next_free_slot;
          const errMsg = 'slot waktu di ' + t + ' sudah terisi job ' + slotConf.id + ' ("' + (slotConf.title || slotConf.file) + '")' +
            (suggested ? ' — slot kosong berikutnya: ' + suggested.label : '');
          if (targets.length === 1) {
            return sendJson(res, 409, {
              error: errMsg,
              conflict_job: { id: slotConf.id, title: slotConf.title || slotConf.file, status: slotConf.status, scheduled_at: slotConf.scheduled_at || slotConf.posted_at },
              suggested_slot: suggested,
            });
          }
          skipped.push({ target: t, reason: errMsg, suggested_slot: suggested });
          continue;
        }
      }
    }
    const rule = getDestinationRule(t);
    const targetWarnings = findSimilarThemes(t, body.title || '', hasBlogger ? '' : body.file, schedIso);
    for (const w of targetWarnings) allWarnings.push(Object.assign({ target: t }, w));

    const perTarget = hasBlogger
      ? Object.assign({}, body, {
          target: t,
          job_type: 'article',
          content: normalizedContent,
          scheduled_at: schedIso || undefined,
          publish_date: schedIso || undefined,
        })
      : Object.assign({}, body, {
          target: t,
          job_type: 'video',
          privacyStatus: body.privacyStatus || rule.privacy_default || 'public',
          isShort: typeof body.isShort === 'boolean' ? body.isShort : !!rule.is_short_default,
        });
    if (rule.platform === 'facebook' || rule.platform === 'blogger') delete perTarget.thumbnail;
    if (rule.platform === 'blogger') delete perTarget.file;
    let nj;
    try { nj = addJob(perTarget, ctx.user, initialStatus); } catch (e) {
      return sendJson(res, 400, { error: String(e.message) });
    }
    created.push(nj);
    logActivity(ctx.user, 'job_created', nj.id + ' / ' + nj.target + ' / ' + nj.status + ' / ' + nj.file);
    if (initialStatus === 'pending_approval') {
      notifyApproversOfPendingJob(nj, ctx.user, targetWarnings, 'mengajukan job baru');
    } else if (initialStatus === 'queued' && !body.skip_auto_preupload) {
      triggerPreuploadAsync(nj);
    }
  }
  if (!created.length) {
    return sendJson(res, 409, { error: 'semua target yang dipilih bentrok atau sudah ada di antrean', skipped });
  }
  sendJson(res, 201, { job: created[0], jobs: created, skipped, warnings: allWarnings });
});

route('GET', '/api/jobs/:id', (req, res, ctx) => {
  const job = getJob(ctx.params.id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  sendJson(res, 200, { job });
});

async function handleEditJob(req, res, ctx) {
  const job = getJob(ctx.params.id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  if (job.status === 'posting' || job.status === 'uploading' || job.status === 'posted' || job.status === 'cancelled' || EXECUTING.has(job.id)) {
    return sendJson(res, 409, { error: 'job berstatus ' + job.status + ' tidak bisa diedit' });
  }
  const body = await readBody(req);
  const nextTarget = body.target || job.target;
  if (job.status === 'scheduled_on_platform' && body.target && body.target !== job.target) {
    return sendJson(res, 409, { error: 'destinasi job yang sudah ter-upload di platform tidak bisa diubah — batalkan dulu lalu buat job baru' });
  }
  const dest = getDestination(nextTarget);
  // Validasi YouTube pada nilai gabungan hasil edit (judul <= 100 char, long-form wajib thumbnail)
  const mergedValidation = {
    title: body.title !== undefined ? body.title : job.title,
    isShort: typeof body.isShort === 'boolean' ? body.isShort : job.isShort,
    thumbnail: body.thumbnail !== undefined ? body.thumbnail : job.thumbnail,
  };
  const ytErr = validateYouTubeJobInput(mergedValidation, dest);
  if (ytErr) return sendJson(res, 400, { error: ytErr });
  // Gerbang keras saat edit mengganti file/destinasi, atau mengosongkan thumbnail job yang sudah antre/terjadwal
  if (body.file !== undefined || body.target !== undefined) {
    const gateErr = checkYouTubeJobGate(
      {
        file: body.file !== undefined ? body.file : job.file,
        thumbnail: mergedValidation.thumbnail,
        isShort: mergedValidation.isShort,
      },
      dest,
      { requireThumbnail: ['queued', 'scheduled_on_platform'].includes(job.status) }
    );
    if (gateErr) return sendJson(res, 400, { error: gateErr });
  } else if (['queued', 'scheduled_on_platform'].includes(job.status) &&
      body.thumbnail !== undefined && !String(mergedValidation.thumbnail || '').trim() &&
      dest && dest.platform === 'youtube') {
    return sendJson(res, 400, {
      error: 'Gerbang YouTube (' + dest.id + '): field thumbnail tidak boleh dikosongkan pada job berstatus ' +
        job.status + ' — thumbnail hook wajib ada sebelum tayang',
    });
  }

  const prevSched = job.scheduled_at || null;
  const prevThumb = job.thumbnail || null;
  const nextSched = body.scheduled_at !== undefined ? (body.scheduled_at || null) : (job.scheduled_at || null);
  if (nextSched && job.status !== 'draft' && !body.force_slot) {
    const conf = findSlotConflict(nextTarget, nextSched, job.id);
    if (conf) {
      const suggested = getNextSlots(nextTarget, 6).next_free_slot;
      return sendJson(res, 409, {
        error: 'slot waktu bentrok di ' + nextTarget + ' dengan job ' + conf.id + ' ("' + (conf.title || conf.file) + '")',
        conflict_job: { id: conf.id, title: conf.title || conf.file, status: conf.status },
        suggested_slot: suggested,
      });
    }
  }

  // Jika job sudah ter-upload di platform ('scheduled_on_platform'), WAJIB sinkronkan ke platform (YT/Blogger) agar tidak beda isi!
  if (job.status === 'scheduled_on_platform') {
    if (body.scheduled_at !== undefined && !body.scheduled_at) {
      return sendJson(res, 400, { error: 'jadwal tayang job yang sudah terjadwal di platform tidak boleh dikosongkan' });
    }
    const candidate = Object.assign({}, job);
    if (body.title !== undefined) candidate.title = String(body.title);
    if (body.caption !== undefined) candidate.caption = String(body.caption);
    if (body.content !== undefined) candidate.content = String(body.content);
    if (Array.isArray(body.tags)) candidate.tags = body.tags.map(t => String(t).trim()).filter(Boolean);
    if (Array.isArray(body.labels)) candidate.labels = body.labels.map(t => String(t).trim()).filter(Boolean);
    else if (typeof body.labels === 'string') candidate.labels = body.labels.split(',').map(t => t.trim()).filter(Boolean);
    if (body.categoryId !== undefined) candidate.categoryId = String(body.categoryId);
    if (body.thumbnail !== undefined) {
      if (body.thumbnail) {
        try { resolveThumbnail(body.thumbnail); } catch (te) { return sendJson(res, 400, { error: String(te.message) }); }
      }
      candidate.thumbnail = body.thumbnail || undefined;
    }
    if (body.scheduled_at !== undefined && body.scheduled_at) {
      const d = new Date(body.scheduled_at);
      if (isNaN(d.getTime())) return sendJson(res, 400, { error: 'format scheduled_at tidak valid' });
      candidate.scheduled_at = d.toISOString();
      candidate.publish_at = d.toISOString();
    }
    const scheduleChanged = (candidate.scheduled_at || null) !== prevSched;
    const thumbnailChanged = (candidate.thumbnail || null) !== prevThumb;
    let syncRes = null;
    try {
      if (dest && dest.platform === 'youtube') {
        syncRes = await updateYouTubeVideo(candidate, { thumbnailChanged });
      } else if (dest && dest.platform === 'blogger') {
        syncRes = await updateBloggerPost(candidate, { scheduleChanged });
      }
    } catch (syncErr) {
      return sendJson(res, 502, {
        error: 'gagal sinkron perubahan ke platform (' + (dest ? dest.platform : job.target) + ') — perubahan dibatalkan agar tidak beda isi: ' + String((syncErr && syncErr.message) || syncErr),
      });
    }
    const updated = applyJobPatch(job, body);
    if (updated.scheduled_at) {
      updated.publish_at = updated.scheduled_at;
      if (updated.result) updated.result.publish_at = updated.scheduled_at;
    }
    updated.synced_thumbnail = updated.thumbnail || null;
    updated.platform_synced_at = new Date().toISOString();
    saveJob(updated);
    const warnings = findSimilarThemes(updated.target, updated.title || '', updated.file, updated.scheduled_at || null, updated.id);
    logActivity(ctx.user, 'job_platform_synced', updated.id + ' (' + updated.target + ')' + (scheduleChanged ? ' [reschedule]' : '') + (thumbnailChanged ? ' [thumb]' : ''));
    return sendJson(res, 200, { job: updated, warnings, platform_sync: syncRes });
  }

  try {
    const updated = applyJobPatch(job, body);
    const warnings = findSimilarThemes(updated.target, updated.title || '', updated.file, updated.scheduled_at || null, updated.id);
    logActivity(ctx.user, 'job_edited', updated.id + ' / ' + (updated.title || updated.file));
    sendJson(res, 200, { job: updated, warnings });
  } catch (e) {
    sendJson(res, 400, { error: String(e.message) });
  }
}
route('PATCH', '/api/jobs/:id', handleEditJob);
route('PUT', '/api/jobs/:id', handleEditJob);

async function syncDeletePlatformContent(job) {
  if (!job || job.status !== 'scheduled_on_platform') return { ok: true, skipped: true };
  const dest = getDestination(job.target);
  if (dest && dest.platform === 'youtube') return await deleteYouTubeVideo(job);
  if (dest && dest.platform === 'blogger') return await deleteBloggerPost(job);
  return { ok: true, skipped: true };
}

route('POST', '/api/jobs/:id/cancel', async (req, res, ctx) => {
  const id = ctx.params.id;
  const job = getJob(id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  if (job.status === 'posting' || job.status === 'uploading' || EXECUTING.has(id)) {
    return sendJson(res, 409, { error: 'job sedang diposting/di-upload, tunggu selesai terlebih dahulu' });
  }
  if (job.status === 'posted') {
    return sendJson(res, 409, { error: 'job sudah berstatus posted' });
  }
  const body = await readBody(req);
  let platformDeleted = null;
  if (job.status === 'scheduled_on_platform') {
    try {
      platformDeleted = await syncDeletePlatformContent(job);
    } catch (e) {
      if (!(body.force && hasFullAccess(ctx.user))) {
        return sendJson(res, 502, { error: 'gagal menghapus konten terjadwal di platform: ' + String((e && e.message) || e) });
      }
      platformDeleted = { ok: false, forced: true, error: String((e && e.message) || e) };
    }
  }
  job.status = 'cancelled';
  job.cancelled_by = ctx.user;
  job.cancelled_at = new Date().toISOString();
  if (body.reason) job.cancel_reason = String(body.reason).trim().slice(0, 300);
  if (job.result) job.result.scheduled_on_platform = false;
  saveJob(job);
  logActivity(ctx.user, 'job_cancelled', id + (platformDeleted && !platformDeleted.skipped ? ' [platform deleted]' : ''));
  sendJson(res, 200, { ok: true, job, platform_deleted: platformDeleted });
});

route('DELETE', '/api/jobs/:id', async (req, res, ctx) => {
  const id = ctx.params.id;
  const job = getJob(id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  if (job.status === 'posting' || job.status === 'uploading' || EXECUTING.has(id)) {
    return sendJson(res, 409, { error: 'job sedang diposting/di-upload' });
  }
  let platformDeleted = null;
  if (job.status === 'scheduled_on_platform') {
    const force = ctx.url.searchParams.get('force') === '1' && hasFullAccess(ctx.user);
    try {
      platformDeleted = await syncDeletePlatformContent(job);
    } catch (e) {
      if (!force) {
        return sendJson(res, 502, { error: 'gagal menghapus konten terjadwal di platform: ' + String((e && e.message) || e) });
      }
      platformDeleted = { ok: false, forced: true, error: String((e && e.message) || e) };
    }
  }
  deleteJobFile(id);
  logActivity(ctx.user, 'job_deleted', id + (platformDeleted && !platformDeleted.skipped ? ' [platform deleted]' : ''));
  sendJson(res, 200, { ok: true, deleted: id, platform_deleted: platformDeleted });
});

route('POST', '/api/jobs/:id/submit-review', (req, res, ctx) => {
  const job = getJob(ctx.params.id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  if (!['draft', 'failed'].includes(job.status)) {
    return sendJson(res, 409, { error: 'hanya job draft/failed yang bisa diajukan review' });
  }
  if (job.scheduled_at) {
    const conf = findSlotConflict(job.target, job.scheduled_at, job.id);
    if (conf) {
      const suggested = getNextSlots(job.target, 6).next_free_slot;
      return sendJson(res, 409, {
        error: 'slot waktu bentrok dengan job ' + conf.id + ' ("' + (conf.title || conf.file) + '")',
        suggested_slot: suggested,
      });
    }
  }
  job.status = 'pending_approval';
  delete job.review_note;
  saveJob(job);
  const warnings = findSimilarThemes(job.target, job.title || '', job.file, job.scheduled_at || null, job.id);
  notifyApproversOfPendingJob(job, ctx.user, warnings, 'mengajukan ulang review job');
  logActivity(ctx.user, 'job_review_requested', job.id);
  sendJson(res, 200, { job, warnings });
});

function notifyApproversOfPendingJob(job, requester, warnings, actionLabel) {
  const activeUsers = Object.keys(USERS).filter(u => !(USERS[u] && USERS[u].disabled));
  const approvers = listApproversForJob(job, activeUsers).filter(u => u !== requester);
  for (const appUser of approvers) {
    addMessage({
      to: appUser,
      type: 'approval',
      subject: 'Minta persetujuan posting: ' + (job.title || job.file),
      body: requester + ' ' + (actionLabel || 'mengajukan job') + ' ' + job.id + ' (' + job.target + ') untuk direview & disetujui sebelum tayang.',
    }, requester);
    triggerAgentWebhookAsync(appUser, 'pending_approval', {
      from: requester,
      summary: 'Job menunggu approval: ' + (job.title || job.file) + ' (' + job.target + ')',
      data: { job_id: job.id, target: job.target, created_by: job.created_by },
    });
  }
  sendTelegramApprovalRequest(job, requester, warnings);
}

function assertCanApproveOrReview(user, job, actionName) {
  if (canUserApprove(user, job)) return null;
  if (job && isFacebookTarget(job.target)) {
    return 'job Facebook (' + job.target + ') hanya boleh disetujui/direview oleh yogi atau jkowi; akun "' + user + '" tidak berwenang';
  }
  if (job && isBloggerTarget(job.target)) {
    return 'job Blogger (' + job.target + ') hanya boleh disetujui oleh yogi atau jkowi; akun "' + user + '" tidak berwenang (Teddai hanya QC/revisi)';
  }
  const prof = getAgentProfile(user);
  if (prof.can_approve && job && job.created_by === user && !prof.allow_self_approve) {
    return 'akun ' + user + ' tidak diizinkan self-approve/review job buatan sendiri (minta owner atau aktifkan opsi Self-Approve di Tim & Agen)';
  }
  return 'hanya owner atau agen yang diberi hak Approve yang bisa ' + actionName;
}

route('POST', '/api/jobs/:id/approve', (req, res, ctx) => {
  const job = getJob(ctx.params.id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  const deny = assertCanApproveOrReview(ctx.user, job, 'menyetujui job');
  if (deny) return sendJson(res, 403, { error: deny });
  const updated = approveJobAction(job, ctx.user, 'dashboard');
  sendJson(res, 200, { job: updated });
});

async function handleUnapproveJob(req, res, ctx) {
  if (!canUserUnapprove(ctx.user)) {
    return sendJson(res, 403, { error: 'hanya yogi atau jkowi yang bisa membatalkan persetujuan (unapprove) job' });
  }
  const job = getJob(ctx.params.id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  const body = await readBody(req);
  const updated = unapproveJobAction(job, ctx.user, body.note, 'dashboard');
  sendJson(res, 200, { job: updated });
}
route('POST', '/api/jobs/:id/unapprove', handleUnapproveJob);
route('POST', '/api/jobs/:id/revert', handleUnapproveJob);

route('POST', '/api/jobs/:id/request-revision', async (req, res, ctx) => {
  const job = getJob(ctx.params.id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  if (!canUserRequestRevision(ctx.user, job)) {
    const deny = assertCanApproveOrReview(ctx.user, job, 'meminta revisi');
    return sendJson(res, 403, { error: deny || 'tidak berwenang meminta revisi' });
  }
  const body = await readBody(req);
  const updated = requestJobRevisionAction(job, ctx.user, body.note, 'dashboard');
  sendJson(res, 200, { job: updated });
});

route('POST', '/api/jobs/:id/retry', (req, res, ctx) => {
  const job = getJob(ctx.params.id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  if (!['failed', 'dry_run_ok', 'draft'].includes(job.status)) {
    return sendJson(res, 409, { error: 'hanya job gagal / dry-run / draft yang bisa dimasukkan antrean' });
  }
  if (isBloggerTarget(job.target) && job.status === 'draft' && !canUserApprove(ctx.user, job)) {
    return sendJson(res, 403, { error: 'job Blogger wajib diajukan review (pending_approval) dan disetujui yogi/jkowi terlebih dahulu' });
  }
  const gateErr = checkYouTubeJobGate(job, getDestination(job.target), { requireThumbnail: true });
  if (gateErr) return sendJson(res, 400, { error: gateErr });
  job.status = 'queued';
  job.retry_count = 0;
  delete job.retry_after;
  delete job.result;
  delete job.posted_at;
  saveJob(job);
  sendJson(res, 200, { job });
});

route('POST', '/api/jobs/:id/duplicate', (req, res, ctx) => {
  if (isNonPosterAgent(ctx.user)) {
    return sendJson(res, 403, { error: ctx.user + ' adalah Analis/QC, bukan poster' });
  }
  const job = getJob(ctx.params.id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  const isArt = job.job_type === 'article' || isBloggerTarget(job.target);
  const dup = isArt
    ? listJobs().find(j => j.target === job.target && String(j.title || '') === String(job.title || '') && ['queued', 'posting', 'pending_approval'].includes(j.status))
    : listJobs().find(j => j.file === job.file && j.target === job.target && ['queued', 'posting', 'pending_approval'].includes(j.status));
  if (dup) return sendJson(res, 409, { error: 'job serupa sudah ada di antrean: ' + dup.id + ' (' + dup.status + ')', job: dup });
  if (!isArt) {
    const gateErr = checkYouTubeJobGate(job, getDestination(job.target), { requireThumbnail: true });
    if (gateErr) return sendJson(res, 400, { error: gateErr });
  }
  const rule = getDestinationRule(job.target);
  const copy = addJob(isArt ? {
    job_type: 'article',
    target: job.target,
    title: job.title,
    content: job.content,
    labels: job.labels,
    is_draft: !!job.is_draft,
    dry_run: false,
  } : {
    file: job.file,
    target: job.target,
    title: job.title,
    caption: job.caption,
    tags: job.tags,
    categoryId: job.categoryId,
    privacyStatus: job.privacyStatus || rule.privacy_default || 'public',
    isShort: job.isShort,
    thumbnail: job.thumbnail,
    dry_run: false,
  }, ctx.user, isArt ? 'pending_approval' : 'queued');
  logActivity(ctx.user, 'job_created', copy.id + ' / duplikat dari ' + job.id);
  sendJson(res, 201, { job: copy });
});

route('POST', '/api/jobs/:id/post', async (req, res, ctx) => {
  const job = getJob(ctx.params.id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  if (job.status === 'posting' || EXECUTING.has(job.id)) return sendJson(res, 409, { error: 'job sedang diposting' });
  if (job.status === 'posted') return sendJson(res, 409, { error: 'job sudah terposting', job });
  if (job.status === 'pending_approval' && !hasFullAccess(ctx.user)) {
    return sendJson(res, 403, { error: 'job masih menunggu persetujuan owner / agen full akses' });
  }
  const body = await readBody(req);
  const forceLive = body.live === true || (job.status === 'dry_run_ok' && body.live !== false);
  if (forceLive || !job.dry_run) {
    const gateErr = checkYouTubeJobGate(job, getDestination(job.target), { requireThumbnail: true });
    if (gateErr) return sendJson(res, 400, { error: gateErr });
  }
  const isAsync = ctx.url.searchParams.get('async') === '1';
  if (isAsync) {
    executeJob(job, { forceLive, noAutoRetry: true }).catch(e => {
      console.error('[api] async executeJob error:', String(e && e.message || e));
    });
    return sendJson(res, 202, { started: true, job: Object.assign({}, job, { status: 'posting' }) });
  }
  sendJson(res, 200, { job: await executeJob(job, { forceLive, noAutoRetry: true }) });
});

// Videos, Video Metadata, Thumbnails & Streaming
route('GET', '/api/videos', (req, res, ctx) => {
  const force = ctx.url.searchParams.get('refresh') === '1';
  sendJson(res, 200, { videos: listNasVideos(force) });
});

route('GET', '/api/videos/usage', (req, res) => {
  const usage = {};
  for (const j of listJobs()) {
    const u = usage[j.file] || (usage[j.file] = { count: 0, posted_count: 0, targets: [], posted_targets: [], last_posted: null, jobs: [] });
    u.count++;
    if (!u.targets.includes(j.target)) u.targets.push(j.target);
    if (j.status === 'posted') {
      u.posted_count++;
      if (!u.posted_targets.includes(j.target)) u.posted_targets.push(j.target);
      if (!u.last_posted || (j.posted_at || '') > u.last_posted) u.last_posted = j.posted_at;
    }
    u.jobs.push(j.id);
  }
  sendJson(res, 200, { usage });
});

route('GET', '/api/videos/meta', (req, res) => {
  sendJson(res, 200, { meta: readVideoMeta() });
});

route('POST', '/api/videos/meta', async (req, res, ctx) => {
  const body = await readBody(req);
  if (!body.path) return sendJson(res, 400, { error: 'path video wajib' });
  try {
    const entry = setVideoMeta(body.path, { status: body.status, note: body.note }, ctx.user);
    logActivity(ctx.user, 'video_meta_updated', body.path + ' -> ' + entry.status);
    sendJson(res, 200, { path: body.path, meta: entry });
  } catch (e) {
    sendJson(res, 400, { error: String(e.message) });
  }
});

route('GET', '/api/thumbnails', (req, res, ctx) => {
  const force = ctx.url.searchParams.get('refresh') === '1';
  sendJson(res, 200, { thumbnails: listThumbnails(force) });
});

route('POST', '/api/thumbnails/upload', async (req, res, ctx) => {
  const body = await readBody(req, 3.5 * 1024 * 1024);
  if (!body.data) return sendJson(res, 400, { error: 'data gambar wajib' });
  try {
    const saved = saveUploadedThumbnail(body.filename || 'thumb.jpg', body.data);
    logActivity(ctx.user, 'thumbnail_uploaded', saved.path);
    sendJson(res, 201, { thumbnail: saved });
  } catch (e) {
    sendJson(res, 400, { error: String(e.message) });
  }
});

route('GET', '/api/thumbnails/view', (req, res, ctx) => {
  const rel = ctx.url.searchParams.get('path') || '';
  try {
    const info = resolveThumbnail(rel);
    res.writeHead(200, { 'Content-Type': info.mime, 'Cache-Control': 'private, max-age=300' });
    fs.createReadStream(info.abs).pipe(res);
  } catch (e) {
    sendJson(res, 404, { error: String(e.message) });
  }
});

route('GET', '/api/stream', (req, res, ctx) => {
  const rel = ctx.url.searchParams.get('path') || '';
  if (!rel.startsWith('videos/') || rel.includes('..') || rel.includes('\0') || rel.includes('\\')) {
    return sendJson(res, 400, { error: 'path tidak valid' });
  }
  let abs;
  try { abs = resolveVideo(rel); } catch (e) {
    const status = /di luar|tidak valid/i.test(e.message) ? 400 : 404;
    return sendJson(res, status, { error: e.message });
  }
  let st;
  try { st = fs.statSync(abs); if (!st.isFile()) throw new Error('bukan file'); } catch (e) {
    return sendJson(res, 404, { error: 'file tidak ditemukan' });
  }
  const total = st.size;
  const range = req.headers.range;
  if (total === 0) {
    if (range) {
      res.writeHead(416, { 'Content-Range': 'bytes */0' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': 0 });
    return res.end();
  }
  const stream = (start, end, code, headers) => {
    res.writeHead(code, headers);
    const rs = fs.createReadStream(abs, { start, end });
    rs.on('error', () => { try { res.destroy(); } catch (e) { } });
    res.on('close', () => { try { rs.destroy(); } catch (e) { } });
    rs.pipe(res);
  };
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (!m[1] && !m[2])) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + total });
      return res.end();
    }
    let start, end;
    if (!m[1] && m[2]) {
      const suffix = parseInt(m[2], 10);
      if (isNaN(suffix) || suffix <= 0) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + total });
        return res.end();
      }
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
    }
    if (isNaN(start) || isNaN(end) || start < 0 || start >= total || start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + total });
      return res.end();
    }
    stream(start, end, 206, {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
      'Content-Length': end - start + 1,
    });
  } else {
    stream(0, total - 1, 200, {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Length': total,
    });
  }
});

// Calendar (WIB timezone + fixed result.url + cross-month 7-day upcoming)
route('GET', '/api/calendar', (req, res, ctx) => {
  const today = todayWibStr();
  const month = ctx.url.searchParams.get('month') || today.slice(0, 7);
  const all = listJobs().map(j => {
    const d = j.scheduled_at || j.posted_at || j.created_at;
    return {
      id: j.id,
      file: j.file,
      target: j.target,
      title: j.title || j.file,
      status: j.status,
      date: toWibDateStr(d),
      scheduled_at: j.scheduled_at || null,
      scheduled_at_wib: j.scheduled_at_wib || (j.scheduled_at ? toWibIso(j.scheduled_at) : null),
      url: (j.result && j.result.url) || null,
    };
  });
  const monthJobs = all.filter(j => j.date && j.date.startsWith(month));
  const endDate = toWibDateStr(new Date(Date.now() + 6 * 86400000));
  const upcoming = all
    .filter(j => j.date && j.date >= today && j.date <= endDate)
    .sort((a, b) => a.date.localeCompare(b.date));
  sendJson(res, 200, { month, today, jobs: monthJobs, upcoming });
});

// Analytics, YouTube re-auth, FB comments, YT comments
route('GET', '/api/analytics', async (req, res, ctx) => {
  const data = await getAnalytics(ctx.url.searchParams.get('refresh') === '1');
  sendJson(res, 200, data);
});

route('GET', '/api/analytics/yt-auth-url', (req, res, ctx) => {
  const channel = ctx.url.searchParams.get('channel') || 'yt-moodbyte';
  const dest = resolveYtDest(channel);
  if (!dest) return sendJson(res, 400, { error: 'channel YT tidak dikenal: ' + channel });
  sendJson(res, 200, {
    url: ytAuthUrl(dest.id),
    channel: dest.id,
    name: dest.name,
    note: 'Buka URL ini, pilih akun YouTube ' + dest.name + ', izinkan, lalu tempel URL localhost (?code=...) untuk menyimpan refresh token (' + dest.env_token_key + ').',
  });
});

route('POST', '/api/analytics/yt-auth-code', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa memperbarui token YouTube' });
  const body = await readBody(req);
  const channel = body.channel || 'yt-moodbyte';
  const code = String(body.code || '').trim();
  const dest = resolveYtDest(channel);
  if (!dest || !code) return sendJson(res, 400, { error: 'channel YT valid + code wajib' });
  const r = await ytExchangeAuthCode(dest.id, code);
  logActivity(ctx.user, 'yt_reauth', 'refresh token YT ' + dest.id + ' (' + r.env_key + ') diperbarui');
  sendJson(res, 200, { ok: true, channel: dest.id, env_key: r.env_key, note: 'refresh token tersimpan. Statistik & upload YouTube kini siap.' });
});

route('GET', '/api/fb/comments', async (req, res, ctx) => {
  const videoId = ctx.url.searchParams.get('video_id') || '';
  const target = ctx.url.searchParams.get('target') || 'fb-moodbyte';
  if (!videoId) return sendJson(res, 400, { error: 'video_id wajib' });
  const comments = await fbListComments(videoId, target);
  sendJson(res, 200, { comments });
});

route('POST', '/api/fb/comments/:id/reply', async (req, res, ctx) => {
  const commentId = ctx.params.id;
  const body = await readBody(req);
  const message = String(body.message || '').trim();
  const target = body.target || 'fb-moodbyte';
  if (!commentId || !message) return sendJson(res, 400, { error: 'comment id + pesan wajib' });
  const d = await fbReplyComment(commentId, message, target);
  logActivity(ctx.user, 'fb_comment_reply', 'balas komentar FB ' + target + ' ' + commentId);
  sendJson(res, 200, { ok: true, id: d.id });
});

route('GET', '/api/yt/comments', async (req, res, ctx) => {
  const videoId = ctx.url.searchParams.get('video_id') || '';
  const channel = ctx.url.searchParams.get('channel') || 'yt-moodbyte';
  const dest = resolveYtDest(channel);
  if (!videoId || !dest) return sendJson(res, 400, { error: 'video_id + channel YT valid wajib' });
  try {
    const comments = await ytListComments(videoId, dest.id);
    sendJson(res, 200, { comments });
  } catch (e) {
    sendJson(res, e.status || 500, { error: String(e.message || e), needs_reauth: !!e.needs_reauth });
  }
});

route('POST', '/api/yt/comments/:id/reply', async (req, res, ctx) => {
  const commentId = ctx.params.id;
  const body = await readBody(req);
  const dest = resolveYtDest(body.channel || 'yt-moodbyte');
  const message = String(body.message || '').trim();
  if (!commentId || !message || !dest) return sendJson(res, 400, { error: 'comment id + channel + pesan wajib' });
  try {
    const d = await ytReplyComment(commentId, dest.id, message);
    logActivity(ctx.user, 'yt_comment_reply', 'balas komentar YT ' + dest.id + ' ' + commentId);
    sendJson(res, 200, { ok: true, id: d.id });
  } catch (e) {
    sendJson(res, e.status || 500, { error: String(e.message || e), needs_reauth: !!e.needs_reauth });
  }
});

// YouTube Outlier & Small-Channel Breakout Research (Suggest 0 kuota + API v3 102 unit + Bank Konten + Tugas Agen)
route('GET', '/api/yt/suggest', async (req, res, ctx) => {
  const q = ctx.url.searchParams.get('q') || '';
  const hl = ctx.url.searchParams.get('hl') || 'id';
  const gl = ctx.url.searchParams.get('gl') || 'ID';
  try {
    const out = await fetchYtSuggestions(q, { hl, gl });
    sendJson(res, 200, out);
  } catch (e) {
    sendJson(res, 502, { error: String((e && e.message) || e), suggestions: [] });
  }
});

route('POST', '/api/yt/outlier-search', async (req, res, ctx) => {
  const body = await readBody(req);
  try {
    const out = await searchYtOutliers(body);
    logActivity(ctx.user, 'yt_outlier_search', '"' + out.query + '" (' + out.filters.duration + ', ' + out.filters.upload_date + ', maxSub=' + out.filters.max_subs + ') -> ' + out.matched_count + '/' + out.total_scanned + (out.cached ? ' [cache]' : ' [102u]'));
    sendJson(res, 200, out);
  } catch (e) {
    sendJson(res, e.status || 502, { error: String((e && e.message) || e), needs_reauth: !!(e && e.needs_reauth) });
  }
});

route('POST', '/api/yt/outlier-to-bank', async (req, res, ctx) => {
  const body = await readBody(req);
  const video = body.video && typeof body.video === 'object' ? body.video : body;
  const target = String(body.target || 'yt-moodbyte').trim();
  if (!video || !String(body.title || video.title || '').trim()) {
    return sendJson(res, 400, { error: 'data video outlier (title) wajib diisi' });
  }
  const built = buildOutlierBankItem(video, target, body.title, body.angle);
  if (body.hook) built.hook = String(body.hook).trim().slice(0, 120);
  const gate = evaluateContentIdea(built, {
    existingIdeas: listContentBank({ status: 'all' }),
    existingJobs: listJobs(),
    target,
  });
  const payload = Object.assign({}, built, {
    target,
    status: gate.status === 'rejected' ? 'idea' : gate.status,
    confidence: gate.confidence === 'rendah' && built.source_url ? 'sedang' : gate.confidence,
    fact_status: gate.fact_status,
    source_valid: true,
    source_name: built.source_name,
    source_trend: built.source_name,
    source_url: built.source_url,
    research_date: built.research_date,
    data_date: built.research_date,
    flags: gate.flags,
    notes: built.notes + (gate.reject_reason ? (' | catatan_gate: ' + gate.reject_reason) : ''),
  });
  // Jika duplikat di Bank Konten, tolak 409 agar tetap rapi
  if (gate.flags && gate.flags.some(f => /duplikat/i.test(f))) {
    return sendJson(res, 409, { error: 'ide outlier serupa sudah ada di Bank Konten atau antrean (' + gate.reject_reason + ')', gate });
  }
  const saved = addContentBankItems([payload], ctx.user);
  if (!saved.length) return sendJson(res, 409, { error: 'ide dengan judul & target tersebut sudah ada di Bank Konten' });
  logActivity(ctx.user, 'yt_outlier_to_bank', saved[0].id + ' [' + target + '] ' + saved[0].title);
  sendJson(res, 201, { item: saved[0], gate });
});

route('POST', '/api/yt/outlier-to-task', async (req, res, ctx) => {
  const body = await readBody(req);
  const video = body.video && typeof body.video === 'object' ? body.video : body;
  const target = String(body.target || 'yt-moodbyte').trim();
  const title = String(body.title || (video && video.title) || '').trim();
  if (!title) return sendJson(res, 400, { error: 'judul referensi video wajib diisi' });
  const dest = getDestination(target);
  const assignee = String(body.assigned_to || (dest && dest.owner_agent) || 'vigay').trim().toLowerCase();
  const views = Number((video && video.views) || 0);
  const subs = video && video.subscribers != null ? Number(video.subscribers) : null;
  const ratio = video && video.outlier_ratio != null ? video.outlier_ratio : null;
  const descLines = [
    'Riset & adaptasi video outlier YouTube untuk destinasi: ' + target,
    'Judul Referensi: ' + title,
    'Channel: ' + String((video && video.channel_title) || '-') + (subs != null ? (' (' + subs + ' subs)') : ' (sub tersembunyi)'),
    'Performa: ' + views + ' views' + (ratio != null ? (' — Outlier ' + ratio + 'x') : '') + ' | Durasi: ' + String((video && video.duration_label) || '-'),
    'URL Referensi: ' + String((video && video.url) || '-'),
  ];
  if (body.note) descLines.push('Catatan: ' + String(body.note).trim());
  const task = addTask({
    title: '[Outlier YT] ' + title.slice(0, 120),
    description: descLines.join('\n'),
    assigned_to: assignee,
    priority: ['low', 'normal', 'high'].includes(body.priority) ? body.priority : 'normal',
    category: 'research',
    target,
    source_url: String((video && video.url) || ''),
  }, ctx.user);
  logActivity(ctx.user, 'yt_outlier_to_task', task.id + ' -> ' + assignee + ' (' + target + ')');
  if (assignee && assignee !== ctx.user) {
    triggerAgentWebhookAsync(assignee, 'task_assigned', {
      from: ctx.user,
      summary: 'Tugas riset outlier YT baru untuk ' + target + ': ' + title.slice(0, 90),
      data: { task_id: task.id, target, video_url: String((video && video.url) || '') },
    });
  }
  sendJson(res, 201, { task });
});

route('POST', '/api/yt/outlier-ai-adapt', async (req, res, ctx) => {
  const body = await readBody(req);
  const video = body.video && typeof body.video === 'object' ? body.video : body;
  const target = String(body.target || 'yt-moodbyte').trim();
  try {
    const out = await adaptOutlierIdeaWithAi(video, target, ctx.user);
    logActivity(ctx.user, 'yt_outlier_ai_adapt', target + ' <- ' + String((video && video.title) || '').slice(0, 80));
    sendJson(res, 200, out);
  } catch (e) {
    sendJson(res, e.status || 502, { error: String((e && e.message) || e) });
  }
});

// Telegram settings (owner-only)
route('GET', '/api/settings/telegram', (req, res) => {
  sendJson(res, 200, getTelegramStatus());
});

route('POST', '/api/settings/telegram', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa mengatur Telegram' });
  const body = await readBody(req);
  if (body.bot_token != null && String(body.bot_token).trim()) {
    updateEnvKey('TELEGRAM_BOT_TOKEN', String(body.bot_token).trim());
  }
  if (body.chat_id != null) {
    updateEnvKey('TELEGRAM_CHAT_ID', String(body.chat_id).trim());
  }
  logActivity(ctx.user, 'telegram_updated', '');
  sendJson(res, 200, getTelegramStatus());
});

route('POST', '/api/settings/telegram/test', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa tes Telegram' });
  const r = await sendTelegram('✅ [KontenHub] Tes notifikasi Telegram berhasil! (' + new Date().toLocaleString('id-ID') + ')');
  sendJson(res, r.ok ? 200 : 400, r);
});

// AI Model settings (owner-only untuk ubah, semua bisa baca model aktif)
route('GET', '/api/settings/ai', async (req, res, ctx) => {
  const cfg = getAiModelConfig();
  const fetchModels = ctx.url.searchParams.get('models') === '1';
  const models = fetchModels ? await listOmniModels(ctx.url.searchParams.get('refresh') === '1') : [];
  sendJson(res, 200, { primary: cfg.primary, fallback: cfg.fallback, models });
});

route('POST', '/api/settings/ai', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa mengubah model AI' });
  const body = await readBody(req);
  if (body.primary != null && String(body.primary).trim()) {
    updateEnvKey('AI_MODEL', String(body.primary).trim());
  }
  if (body.fallback != null) {
    updateEnvKey('AI_FALLBACK_MODEL', String(body.fallback).trim());
  }
  logActivity(ctx.user, 'ai_model_updated', getAiModelConfig().primary + ' (fallback: ' + (getAiModelConfig().fallback || '-') + ')');
  sendJson(res, 200, getAiModelConfig());
});

// Helper: ringkasan konteks live KontenHub untuk Otak AI (OmniRoute)
function buildHubSnapshot() {
  return buildRichHubContext();
}

function parseJsonObjectLoose(raw) {
  return parseJsonLoose(raw);
}

async function respondAiInDiscussion(post) {
  const k = readKnowledge();
  const rootId = post.parent_id || post.id;
  const allCh = listDiscussions(post.channel);
  const threadAll = allCh.filter(p => p.id === rootId || p.parent_id === rootId);
  // Anti-loop guard: jika bukan owner (yogi) yang memanggil dan AI sudah membalas >=2x sejak pesan terakhir yogi, hentikan
  if (post.author !== 'yogi') {
    let aiRepliesSinceYogi = 0;
    for (let i = threadAll.length - 1; i >= 0; i--) {
      if (threadAll[i].author === 'yogi') break;
      if (threadAll[i].author === 'ai') aiRepliesSinceYogi++;
    }
    if (aiRepliesSinceYogi >= 2) return;
  }
  const contextPosts = threadAll.slice(-10);
  const threadText = contextPosts.map(p => p.author + ': ' + p.text).join('\n');
  let refText = '';
  if (post.ref && post.ref.type) {
    refText = '\nLampiran: ' + post.ref.type + ' -> ' + (post.ref.label || post.ref.id);
    if (post.ref.type === 'job') {
      const j = getJob(post.ref.id);
      if (j) refText += ' (status=' + j.status + ', target=' + j.target + ', judul=' + (j.title || j.file) + ')';
    } else if (post.ref.type === 'task') {
      const t = getTask(post.ref.id);
      if (t) refText += ' (status=' + t.status + ', assigned=' + t.assigned_to + ', judul=' + t.title + ')';
    }
  }
  const sys = 'Kamu adalah Otak AI (Co-Manager & Analis Riset) di ruang diskusi KontenHub yang bekerja selaras dengan owner dan seluruh agen aktif. ' +
    'Hormati pembagian peran & hak approval tiap agen yang tertulis di Snapshot. Berikan informasi, opsi, atau rekomendasi yang jelas agar agen bisa meriset lanjut & memutuskan sendiri. ' +
    'Jawab singkat, konkret, dan actionable dalam Bahasa Indonesia (kecuali diminta menulis caption English). ' +
    'JANGAN tulis "@ai" di balasanmu. Jika memang perlu meneruskan ke agen tertentu, sebut @username-nya secara wajar. Konteks brand: ' + k.brand + ' Aturan: ' + (k.rules || []).join(' ');
  const userMsg = 'Channel: #' + post.channel + '\nSnapshot KontenHub saat ini:\n' + buildHubSnapshot() + refText +
    '\n\nIsi thread diskusi:\n' + threadText + '\n\nBerikan jawaban/saran terbaikmu untuk pesan terakhir dari ' + post.author + '.';
  const r = await callOmniChat('ai', [
    { role: 'system', content: sys },
    { role: 'user', content: userMsg },
  ]);
  const replyText = r.ok
    ? String(r.text || '').replace(/@ai\b/gi, 'AI').trim()
    : ('Maaf, Otak AI sedang terkendala: ' + (r.error || 'error'));
  if (!replyText) return;
  const savedReply = addDiscussion({ channel: post.channel, parent_id: rootId, text: replyText }, 'ai', Object.keys(USERS));
  if (savedReply && Array.isArray(savedReply.mentions)) {
    for (const targetAgent of savedReply.mentions.filter(m => m !== 'ai' && m !== post.author)) {
      triggerAgentWebhookAsync(targetAgent, 'mention', {
        from: 'ai',
        summary: '#' + post.channel + ' @ai: ' + replyText.slice(0, 180),
        data: { post_id: savedReply.id, channel: post.channel, parent_id: rootId },
      });
    }
  }
  logActivity('ai', 'discussion_reply', '#' + post.channel + ' balas ' + post.author + (r.model ? ' (' + r.model + ')' : ''));
}

// AI Co-Manager: Siapkan draft job otomatis dari file video NAS (membaca rule destinasi)
route('POST', '/api/ai/prep-job', async (req, res, ctx) => {
  const body = await readBody(req);
  const file = String(body.file || '').trim();
  const target = String(body.target || '').trim();
  if (!file || !isValidDestination(target)) {
    return sendJson(res, 400, { error: 'file + target valid wajib' });
  }
  try { resolveVideo(file); } catch (e) { return sendJson(res, 400, { error: String(e.message) }); }
  const k = readKnowledge();
  const rule = getDestinationRule(target);
  const vMeta = readVideoMeta()[file] || {};
  const isId = rule.language === 'id';
  const sys = (isId
    ? 'Kamu co-manager konten Bahasa Indonesia untuk ' + rule.name + ' (' + rule.audience + '). Jawab HANYA objek JSON valid dengan key: "title", "caption", "tags" (array 5-8 kata kunci). Ikuti aturan judul & template destinasi.'
    : 'You are an ENGLISH-ONLY content co-manager for ' + rule.name + ' (' + rule.audience + '). Reply ONLY with a valid JSON object with keys: "title", "caption", "tags" (array of 5-8 English keywords). Zero Indonesian words. Follow the destination title rules and CTA/hashtags strictly.') +
    ' Format: ' + rule.format + '. Title rules: ' + rule.title_rules + '. Caption template: ' + rule.caption_template +
    '. CTA: ' + rule.cta + '. Hashtags: ' + rule.hashtags + '. Notes: ' + rule.notes + ' Brand context: ' + k.brand;
  const baseName = file.split('/').pop().replace(/\.mp4$/i, '').replace(/[-_]+/g, ' ');
  const r = await callOmniChat(ctx.user, [
    { role: 'system', content: sys },
    { role: 'user', content: 'File: ' + file + '\nNama dasar: ' + baseName + '\nDestinasi: ' + target + (vMeta.note ? '\nCatatan video: ' + vMeta.note : '') },
  ]);
  if (!r.ok) return sendJson(res, 502, { error: r.error });
  const parsed = parseJsonObjectLoose(r.text) || {};
  const title = String(parsed.title || baseName).slice(0, 100);
  const caption = String(parsed.caption || r.text || '').trim();
  const tags = Array.isArray(parsed.tags) ? parsed.tags.map(x => String(x).trim()).filter(Boolean).slice(0, 12) : [];
  const initialStatus = ['draft', 'pending_approval'].includes(body.initial_status) ? body.initial_status : 'pending_approval';
  const nextSlot = getNextSlots(target, 6).next_free_slot;
  const scheduledAt = body.scheduled_at || (nextSlot ? nextSlot.iso : undefined);
  const nj = addJob({
    file,
    target,
    title,
    caption,
    tags,
    privacyStatus: rule.privacy_default || 'public',
    isShort: !!rule.is_short_default,
    scheduled_at: scheduledAt,
    dry_run: false,
  }, ctx.user, initialStatus);
  const warnings = findSimilarThemes(target, title, file, scheduledAt || null, nj.id);
  logActivity(ctx.user, 'ai_job_prepped', nj.id + ' / ' + target + ' / ' + title);
  if (initialStatus === 'pending_approval') {
    notifyApproversOfPendingJob(nj, ctx.user, warnings, 'menyiapkan draft AI');
  }
  sendJson(res, 201, { job: nj, model: r.model, used_fallback: !!r.used_fallback, warnings });
});

// AI Co-Manager: Audit / cek kualitas job sebelum tayang (mengikuti rule destinasi)
route('POST', '/api/ai/review-job/:id', async (req, res, ctx) => {
  const job = getJob(ctx.params.id);
  if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
  const k = readKnowledge();
  const rule = getDestinationRule(job.target);
  const sys = 'Kamu auditor kualitas konten KontenHub untuk destinasi ' + rule.name + '. Evaluasi singkat dalam Bahasa Indonesia: ' +
    '1) Kelayakan: SIAP TAYANG atau PERLU REVISI, 2) Kesesuaian bahasa (wajib ' + (rule.language === 'id' ? 'Bahasa Indonesia' : 'ENGLISH ONLY') + '), ' +
    '3) Kesesuaian format/CTA/hashtag destinasi (' + rule.format + '; CTA: ' + rule.cta + '; Hashtag: ' + rule.hashtags + '; Aturan judul: ' + rule.title_rules + '), ' +
    '4) Saran perbaikan konkret (maks 4 poin singkat). Catatan destinasi: ' + rule.notes + ' Brand: ' + k.brand;
  const userMsg = 'Target: ' + job.target + '\nFile: ' + job.file + '\nJudul: ' + (job.title || '(kosong)') +
    '\nCaption:\n' + (job.caption || '(kosong)') + '\nTags: ' + ((job.tags || []).join(', ') || '(kosong)') +
    '\nShorts: ' + (job.isShort !== false ? 'ya' : 'tidak') + '\nPrivasi: ' + (job.privacyStatus || rule.privacy_default || 'public') +
    '\nThumbnail: ' + (job.thumbnail || '(kosong)');
  const r = await callOmniChat(ctx.user, [
    { role: 'system', content: sys },
    { role: 'user', content: userMsg },
  ]);
  if (!r.ok) return sendJson(res, 502, { error: r.error });
  job.ai_review = { at: new Date().toISOString(), by: ctx.user, model: r.model || '', summary: r.text };
  saveJob(job);
  logActivity(ctx.user, 'ai_job_reviewed', job.id);
  sendJson(res, 200, { review: r.text, model: r.model, used_fallback: !!r.used_fallback, job });
});

// AI Co-Manager: Saran balasan komentar FB & YT
route('POST', '/api/ai/suggest-reply', async (req, res, ctx) => {
  const body = await readBody(req);
  const comment = String(body.comment || '').trim();
  if (!comment) return sendJson(res, 400, { error: 'comment wajib' });
  const k = readKnowledge();
  const isId = body.channel === 'askhila';
  const sys = isId
    ? 'Kamu admin Askhila Media. Tulis 1 balasan komentar singkat (1-2 kalimat), ramah, hangat, Bahasa Indonesia natural. Tanpa tanda kutip pembungkus. Brand: ' + k.brand
    : 'You are the MoodByte Page admin. Write 1 short, warm, encouraging reply (1-2 sentences) in ENGLISH ONLY. No surrounding quotes. Brand: ' + k.brand;
  const r = await callOmniChat(ctx.user, [
    { role: 'system', content: sys },
    { role: 'user', content: 'Video: ' + (body.video_title || '-') + '\nKomentar penonton: ' + comment },
  ]);
  if (!r.ok) return sendJson(res, 502, { error: r.error });
  sendJson(res, 200, { reply: String(r.text || '').trim().replace(/^["']|["']$/g, ''), model: r.model });
});

// AI Co-Manager: Ringkasan & rekomendasi harian tim (opsional posting ke #umum)
route('POST', '/api/ai/daily-brief', async (req, res, ctx) => {
  const body = await readBody(req);
  const k = readKnowledge();
  const sys = 'Kamu AI Co-Manager untuk KontenHub (tim: Yogi owner, Jkowi, Vigay). ' +
    'Buat ringkasan operasional harian Bahasa Indonesia yang padat & actionable (maks 10 baris): ' +
    '1) Ringkasan status konten & antrean, 2) Hal mendesak (job gagal / approval / task), ' +
    '3) Rekomendasi 1 aksi konkret masing-masing untuk Yogi, Jkowi, dan Vigay. ' +
    'JANGAN menulis "@ai". Konteks brand: ' + k.brand;
  const r = await callOmniChat(ctx.user, [
    { role: 'system', content: sys },
    { role: 'user', content: 'Snapshot KontenHub:\n' + buildHubSnapshot() },
  ]);
  if (!r.ok) return sendJson(res, 502, { error: r.error });
  const brief = String(r.text || '').replace(/@ai\b/gi, 'AI').trim();
  let posted = null;
  const channels = getDiscussionChannels();
  if (body.post_to_channel && channels.includes(body.post_to_channel)) {
    posted = addDiscussion({ channel: body.post_to_channel, text: '📊 Ringkasan & Rekomendasi AI:\n\n' + brief }, 'ai', Object.keys(USERS));
  }
  logActivity(ctx.user, 'ai_daily_brief', posted ? ('diposting ke #' + posted.channel) : 'preview');
  sendJson(res, 200, { brief, model: r.model, used_fallback: !!r.used_fallback, posted });
});

// AI Co-Manager: Morning Brief + Riset Tren otomatis/manual (posting ke #umum)
route('POST', '/api/ai/morning-brief', async (req, res, ctx) => {
  const body = await readBody(req);
  try {
    const out = await runDailyMorningBrief(ctx.user, {
      channel: body.channel,
      include_research: body.include_research !== false,
      post_to_channel: body.post_to_channel !== false,
      notify_telegram: body.notify_telegram !== false,
      mark_scheduled: body.mark_scheduled !== false,
    });
    sendJson(res, 200, out);
  } catch (e) {
    sendJson(res, 502, { error: String((e && e.message) || e) });
  }
});

// Pengaturan Jadwal Briefing Pagi Otomatis & Model Image AI
route('GET', '/api/settings/ai-schedule', (req, res) => {
  const sched = getAiScheduleConfig();
  sendJson(res, 200, {
    schedule: sched,
    image_model: CFG.AI_IMAGE_MODEL || 'aihorde/Flux.1-Schnell fp8 (Compact)',
    channels: getDiscussionChannels(),
  });
});

route('POST', '/api/settings/ai-schedule', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa mengubah jadwal briefing AI' });
  const body = await readBody(req);
  const next = saveAiScheduleConfig({
    morning_brief_enabled: typeof body.morning_brief_enabled === 'boolean' ? body.morning_brief_enabled : undefined,
    morning_brief_time: body.morning_brief_time != null ? String(body.morning_brief_time) : undefined,
    morning_brief_channel: body.morning_brief_channel != null ? String(body.morning_brief_channel) : undefined,
    include_research: typeof body.include_research === 'boolean' ? body.include_research : undefined,
  });
  if (body.image_model != null && String(body.image_model).trim()) {
    updateEnvKey('AI_IMAGE_MODEL', String(body.image_model).trim());
  }
  logActivity(ctx.user, 'ai_schedule_updated', next.morning_brief_time + ' WIB -> #' + next.morning_brief_channel);
  sendJson(res, 200, {
    ok: true,
    schedule: next,
    image_model: CFG.AI_IMAGE_MODEL || 'aihorde/Flux.1-Schnell fp8 (Compact)',
  });
});

// Blogger OAuth 2.0, Blog ID Discovery, & Markdown-to-HTML helper
route('GET', '/api/blogger/auth-url', (req, res, ctx) => {
  const channel = ctx.url.searchParams.get('channel') || 'blogger-teknopedia';
  try {
    sendJson(res, 200, bloggerAuthUrl(channel));
  } catch (e) {
    sendJson(res, e.status || 400, { error: String(e.message) });
  }
});

route('POST', '/api/blogger/auth-code', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa memperbarui token Blogger' });
  const body = await readBody(req);
  try {
    const out = await bloggerExchangeAuthCode(body.channel || 'blogger-teknopedia', body.code);
    logActivity(ctx.user, 'blogger_reauth', out.channel + (out.blog_id ? (' blog=' + out.blog_id) : ''));
    sendJson(res, 200, out);
  } catch (e) {
    sendJson(res, e.status || 400, { error: String(e.message) });
  }
});

route('GET', '/api/blogger/blogs', async (req, res, ctx) => {
  const channel = ctx.url.searchParams.get('channel') || 'blogger-teknopedia';
  try {
    const out = await discoverBloggerBlogs(channel);
    sendJson(res, 200, out);
  } catch (e) {
    sendJson(res, 502, { error: String((e && e.message) || e) });
  }
});

route('POST', '/api/blogger/md-to-html', async (req, res) => {
  const body = await readBody(req, 2 * 1024 * 1024);
  const md = String(body.markdown || body.text || '');
  sendJson(res, 200, { html: markdownToHtml(md) });
});

// Monitor Kesehatan Token (YT Testing Mode 7 hari + Blogger Testing Mode 7 hari + FB Page + status Drive fallback)
route('GET', '/api/settings/token-health', async (req, res, ctx) => {
  const live = ctx.url.searchParams.get('live') === '1';
  const report = await getTokenHealthReport(live);
  report.drive_fallback = getDriveFallbackStatus();
  sendJson(res, 200, report);
});

// Bank Konten (Riset Konten Ramai oleh Otak AI + 7 Gerbang Kualitas & Workflow Approval)
route('GET', '/api/content-bank', (req, res, ctx) => {
  const target = ctx.url.searchParams.get('target') || '';
  const status = ctx.url.searchParams.get('status') || '';
  const confidence = ctx.url.searchParams.get('confidence') || '';
  const includeHidden = ctx.url.searchParams.get('include_hidden') === '1';
  const items = listContentBank({
    target: target || undefined,
    status: status || undefined,
    confidence: confidence || undefined,
    include_hidden: includeHidden,
  });
  const all = listContentBank({ status: 'all' });
  const counts = {};
  for (const it of all) counts[it.status] = (counts[it.status] || 0) + 1;
  sendJson(res, 200, { items, counts });
});

route('GET', '/api/content-bank/persib-facts', async (req, res, ctx) => {
  const refresh = ctx.url.searchParams.get('refresh') === '1';
  const facts = await fetchPersibLiveFacts(refresh);
  sendJson(res, 200, facts);
});

route('POST', '/api/content-bank', async (req, res, ctx) => {
  const body = await readBody(req);
  if (!body.title || !String(body.title).trim()) return sendJson(res, 400, { error: 'judul ide wajib' });
  const target = String(body.target || 'umum').trim();
  const destRule = isValidDestination(target) ? getDestinationRule(target) : null;
  let persibFacts = body.persibFacts;
  if (persibFacts === undefined && (target === 'yt-askhila' || /\bpersib\b/i.test(String(body.title || '') + ' ' + String(body.angle || '')))) {
    persibFacts = await fetchPersibLiveFacts(false).catch(() => null);
  }
  const gate = evaluateContentIdea(body, {
    destRule,
    persibFacts,
    existingBank: listContentBank({ status: 'all' }),
    existingJobs: listJobs(),
  });
  if (gate.is_duplicate) {
    return sendJson(res, 409, {
      error: 'duplikat terdeteksi: ' + gate.reject_reason,
      duplicate_of: gate.duplicate_of,
      gate,
    });
  }
  const payload = Object.assign({}, body, {
    target,
    status: gate.status,
    confidence: gate.confidence,
    fact_status: gate.fact_status,
    source_valid: gate.source_valid,
    source_name: gate.source_name,
    source_trend: gate.source_name,
    source_url: gate.source_url,
    research_date: gate.research_date,
    data_date: gate.data_date,
    reject_reason: gate.reject_reason,
    flags: gate.flags,
  });
  if (gate.status === 'rejected') {
    // Simpan sebagai rejected dengan reject_reason supaya AI tidak mengusulkan ulang, lalu kembalikan status 422
    const savedRej = addContentBankItems([payload], ctx.user);
    return sendJson(res, 422, {
      error: 'ide ditolak gerbang kualitas: ' + gate.reject_reason,
      item: savedRej[0] || payload,
      gate,
    });
  }
  const saved = addContentBankItems([payload], ctx.user);
  if (!saved.length) return sendJson(res, 409, { error: 'ide dengan judul & target tersebut sudah ada di Bank Konten' });
  logActivity(ctx.user, 'content_bank_added', saved[0].title + ' [' + saved[0].status + '/' + saved[0].confidence + ']');
  sendJson(res, 201, { item: saved[0], gate });
});

route('POST', '/api/content-bank/research', async (req, res, ctx) => {
  const body = await readBody(req);
  try {
    const out = await runContentResearch(ctx.user, {
      target: body.target || '',
      topic: body.topic || '',
      count: body.count,
      persibFacts: body.persibFacts,
    });
    sendJson(res, 200, out);
  } catch (e) {
    sendJson(res, 502, { error: String((e && e.message) || e) });
  }
});

route('POST', '/api/content-bank/:id/approve', (req, res, ctx) => {
  const item = getContentBankItem(ctx.params.id);
  if (!item) return sendJson(res, 404, { error: 'item Bank Konten tidak ditemukan' });
  if (item.fact_status === 'false') {
    return sendJson(res, 409, { error: 'ide dengan fakta terbukti salah tidak dapat disetujui — perbaiki judul/klaim terlebih dahulu' });
  }
  if (!item.source_valid && item.confidence === 'rendah' && !hasFullAccess(ctx.user)) {
    return sendJson(res, 409, { error: 'ide tanpa sumber spesifik (confidence rendah) hanya dapat disetujui setelah sumber dilengkapi atau oleh owner/full akses' });
  }
  const updated = updateContentBankItem(item.id, {
    status: 'approved',
    reject_reason: '',
    approved_by: ctx.user,
    approved_at: new Date().toISOString(),
  });
  logActivity(ctx.user, 'content_bank_approved', item.id + ' / ' + item.title);
  sendJson(res, 200, { item: updated });
});

route('POST', '/api/content-bank/:id/reject', async (req, res, ctx) => {
  const item = getContentBankItem(ctx.params.id);
  if (!item) return sendJson(res, 404, { error: 'item Bank Konten tidak ditemukan' });
  const body = await readBody(req);
  const reason = String(body.reason || body.reject_reason || '').trim();
  if (!reason) {
    return sendJson(res, 400, { error: 'alasan penolakan (reason) wajib diisi agar AI tidak mengusulkan ulang topik serupa' });
  }
  const updated = updateContentBankItem(item.id, {
    status: 'rejected',
    reject_reason: reason,
    rejected_by: ctx.user,
    rejected_at: new Date().toISOString(),
  });
  logActivity(ctx.user, 'content_bank_rejected', item.id + ' — ' + reason.slice(0, 100));
  sendJson(res, 200, { item: updated });
});

route('PATCH', '/api/content-bank/:id', async (req, res, ctx) => {
  const body = await readBody(req);
  if (body.status === 'rejected' && !String(body.reject_reason || body.reason || '').trim()) {
    return sendJson(res, 400, { error: 'status rejected wajib menyertakan reject_reason' });
  }
  const updated = updateContentBankItem(ctx.params.id, body);
  if (!updated) return sendJson(res, 404, { error: 'item Bank Konten tidak ditemukan' });
  sendJson(res, 200, { item: updated });
});

route('DELETE', '/api/content-bank/:id', (req, res, ctx) => {
  if (!deleteContentBankItem(ctx.params.id)) return sendJson(res, 404, { error: 'item Bank Konten tidak ditemukan' });
  sendJson(res, 200, { ok: true, deleted: ctx.params.id });
});

route('POST', '/api/content-bank/:id/to-task', async (req, res, ctx) => {
  const item = getContentBankItem(ctx.params.id);
  if (!item) return sendJson(res, 404, { error: 'item Bank Konten tidak ditemukan' });
  if (item.status !== 'approved') {
    return sendJson(res, 409, {
      error: 'hanya ide berstatus approved yang bisa dijadikan tugas/job (status saat ini: ' + item.status + '). Setujui ide terlebih dahulu.',
    });
  }
  if (!item.source_valid && item.confidence === 'rendah') {
    return sendJson(res, 409, { error: 'ide tanpa sumber spesifik (confidence rendah) tidak bisa langsung dijadikan tugas' });
  }
  const body = await readBody(req);
  const to = String(body.assigned_to || '').toLowerCase();
  if (!USERS[to] || USERS[to].disabled) return sendJson(res, 400, { error: 'assigned_to tidak dikenal atau nonaktif' });
  const desc = [
    'Target destinasi: ' + item.target,
    item.hook ? ('Hook / Thumbnail: ' + item.hook) : '',
    item.angle ? ('Konsep: ' + item.angle) : '',
    item.why_trending ? ('Alasan ramai: ' + item.why_trending) : '',
    item.source_name ? ('Sumber: ' + item.source_name + (item.source_url ? ' (' + item.source_url + ')' : '') + ' | Tanggal data: ' + (item.data_date || item.research_date || '-')) : '',
  ].filter(Boolean).join('\n');
  const nt = addTask({
    assigned_to: to,
    type: 'job_create',
    title: 'Produksi konten: ' + item.title,
    description: desc,
    priority: body.priority || 'normal',
    payload: { content_bank_id: item.id, target: item.target },
  }, ctx.user);
  const updatedItem = updateContentBankItem(item.id, { status: 'task', task_id: nt.id });
  logActivity(ctx.user, 'content_bank_to_task', item.id + ' -> ' + nt.id + ' (' + to + ')');
  if (to !== ctx.user) {
    triggerAgentWebhookAsync(to, 'task_assigned', {
      from: ctx.user,
      summary: 'Tugas baru dari Bank Konten: ' + nt.title,
      data: { task_id: nt.id, content_bank_id: item.id },
    });
  }
  sendJson(res, 201, { task: nt, item: updatedItem });
});

// AI Copy / Deskripsi / Caption / Hashtag Generator (untuk Buat Job, Edit Job, & Tugas sebelum post)
route('POST', '/api/ai/generate-copy', async (req, res, ctx) => {
  const body = await readBody(req);
  try {
    const out = await generateAiCopy(ctx.user, body);
    sendJson(res, 200, out);
  } catch (e) {
    sendJson(res, 502, { error: String((e && e.message) || e) });
  }
});

// AI Thumbnail Generator (untuk Pembuatan Job & Edit Job sebelum publish — mode Frame Video / AI Image)
route('POST', '/api/ai/generate-thumbnail', async (req, res, ctx) => {
  const body = await readBody(req);
  try {
    const out = await generateAiThumbnail(ctx.user, body);
    sendJson(res, 200, out);
  } catch (e) {
    const msg = String((e && e.message) || e);
    const code = /tidak valid|wajib|pilih file|di luar/i.test(msg) ? 400 : 502;
    sendJson(res, code, { error: msg });
  }
});

// AI Caption & Office AI (membaca rule per destinasi tujuan!)
route('POST', '/api/ai/draft-caption', async (req, res, ctx) => {
  const body = await readBody(req);
  const k = readKnowledge();
  const target = isValidDestination(body.target) ? body.target : 'fb-moodbyte';
  const rule = getDestinationRule(target);
  let lang = body.language || 'auto';
  if (lang === 'auto') lang = rule.language || 'en';
  const ruleSpec = ' Destination: ' + rule.name + ' (' + rule.audience + '). Format: ' + rule.format +
    '. Title/style rules: ' + rule.title_rules + '. Template: ' + rule.caption_template +
    '. CTA: ' + rule.cta + '. Hashtags: ' + rule.hashtags + '. Notes: ' + rule.notes;
  const sysEn = 'You are a caption assistant for ' + rule.name + '. Write a short motivational caption in ENGLISH ONLY following the destination rule strictly (CTA, hashtags, format). Zero Indonesian words. No fluff.' + ruleSpec + ' Brand context: ' + k.brand;
  const sysId = 'Kamu asisten caption untuk ' + rule.name + '. Buat caption singkat Bahasa Indonesia sesuai rule destinasi (CTA, hashtag, format, audiens). Tanpa basa-basi.' + ruleSpec + ' Konteks brand: ' + k.brand;
  const r = await callOmniChat(ctx.user, [
    { role: 'system', content: lang === 'id' ? sysId : sysEn },
    { role: 'user', content: 'Video: ' + (body.title || body.file || '(tanpa judul)') + '. Destinasi: ' + target },
  ], { task_id: body.task_id || null });
  if (!r.ok) return sendJson(res, 502, { error: r.error });
  sendJson(res, 200, { caption: r.text, language: lang, target, model: r.model });
});

route('POST', '/api/office/ai/request', async (req, res, ctx) => {
  const body = await readBody(req);
  if (!body.prompt) return sendJson(res, 400, { error: 'prompt wajib' });
  const k = readKnowledge();
  const r = await callOmniChat(ctx.user, [
    { role: 'system', content: 'Kamu asisten kantor KontenHub. Jawab Bahasa Indonesia, singkat dan langsung. Konteks brand: ' + k.brand + ' Aturan: ' + (k.rules || []).join(' ') },
    { role: 'user', content: String(body.prompt) },
  ], { model: body.model, task_id: body.task_id || null });
  sendJson(res, r.ok ? 200 : 502, r.ok ? { text: r.text } : { error: r.error });
});

route('GET', '/api/office/ai/usage', (req, res) => {
  sendJson(res, 200, {
    quota: AI_DAILY_QUOTA,
    circuit: getAiCircuitStatus(),
    stats: aiUsageStats(),
  });
});

// Discussions (Dynamic Channels + Reply Threads + @mentions + Ref attachments)
route('GET', '/api/discussions', (req, res, ctx) => {
  const channels = getDiscussionChannels();
  const ch = ctx.url.searchParams.get('channel') || 'umum';
  if (!channels.includes(ch)) return sendJson(res, 400, { error: 'channel tidak dikenal' });
  const allPosts = listDiscussions(ch);
  const reqLimit = parseInt(ctx.url.searchParams.get('limit') || '200', 10);
  const limit = isNaN(reqLimit) || reqLimit <= 0 ? 200 : Math.min(reqLimit, 1000);
  const posts = allPosts.length > limit ? allPosts.slice(-limit) : allPosts;
  const unread = countUnreadDiscussions(ctx.user);
  sendJson(res, 200, {
    channel: ch,
    channels,
    posts,
    total: allPosts.length,
    truncated: allPosts.length > posts.length,
    unread_by_channel: unread.by_channel,
  });
});

route('POST', '/api/discussions/channels', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa menambah channel diskusi' });
  const body = await readBody(req);
  try {
    const out = addDiscussionChannel(body.channel || body.name);
    logActivity(ctx.user, 'channel_created', '#' + out.channel);
    sendJson(res, 201, out);
  } catch (e) {
    sendJson(res, 400, { error: String(e.message) });
  }
});

route('POST', '/api/discussions', async (req, res, ctx) => {
  const body = await readBody(req);
  try {
    const post = addDiscussion(body, ctx.user, Object.keys(USERS));
    logActivity(ctx.user, 'discussion_post', '#' + post.channel + (post.parent_id ? ' (reply)' : '') + ': ' + post.text.slice(0, 80));
    const aiTriggered = !!(post.mentions && post.mentions.includes('ai') && ctx.user !== 'ai');
    if (post.mentions && post.mentions.length) {
      const others = post.mentions.filter(m => m !== ctx.user && m !== 'ai');
      if (others.length) {
        notifyTelegramAsync('💬 [KontenHub #' + post.channel + '] ' + ctx.user + ' menyebut ' + others.map(x => '@' + x).join(', ') + ':\n' + post.text.slice(0, 300));
        for (const targetAgent of others) {
          triggerAgentWebhookAsync(targetAgent, 'mention', {
            from: ctx.user,
            summary: '#' + post.channel + ' ' + ctx.user + ': ' + post.text.slice(0, 200),
            data: { post_id: post.id, channel: post.channel, parent_id: post.parent_id, ref: post.ref },
          });
        }
      }
    }
    if (aiTriggered) {
      respondAiInDiscussion(post).catch(err => {
        console.error('[ai] discussion reply error:', String((err && err.message) || err));
      });
    }
    sendJson(res, 201, { post, ai_triggered: aiTriggered });
  } catch (e) {
    sendJson(res, 400, { error: String(e.message) });
  }
});

route('POST', '/api/discussions/:channel/read', (req, res, ctx) => {
  const ch = ctx.params.channel;
  const channels = getDiscussionChannels();
  if (!channels.includes(ch)) return sendJson(res, 400, { error: 'channel tidak dikenal' });
  const marked = markChannelRead(ch, ctx.user);
  sendJson(res, 200, { ok: true, channel: ch, marked });
});

route('DELETE', '/api/discussions/:id', (req, res, ctx) => {
  const post = getDiscussion(ctx.params.id);
  if (!post) return sendJson(res, 404, { error: 'diskusi tidak ditemukan' });
  if (post.author !== ctx.user && !hasFullAccess(ctx.user)) {
    return sendJson(res, 403, { error: 'hanya penulis atau owner / agen full akses yang bisa menghapus' });
  }
  deleteDiscussionFile(post.id);
  sendJson(res, 200, { ok: true, deleted: post.id });
});

// Office overview, status, knowledge (+ templates)
route('GET', '/api/office/overview', (req, res, ctx) => {
  const ts = listTasks();
  const byStatus = {};
  const byAgent = {};
  for (const t of ts) {
    byStatus[t.status] = (byStatus[t.status] || 0) + 1;
    const a = t.assigned_to || 'unassigned';
    byAgent[a] = byAgent[a] || { open: 0, completed: 0, total: 0 };
    byAgent[a].total++;
    if (t.status === 'completed') byAgent[a].completed++;
    if (['open', 'claimed', 'in_progress', 'blocked'].includes(t.status)) byAgent[a].open++;
  }
  const jobs = listJobs();
  const jobByStatus = {};
  for (const j of jobs) jobByStatus[j.status] = (jobByStatus[j.status] || 0) + 1;
  const msgs = listMessages();
  sendJson(res, 200, {
    tasks: { total: ts.length, by_status: byStatus, by_agent: byAgent },
    jobs: { total: jobs.length, by_status: jobByStatus },
    messages: {
      total: msgs.length,
      unread: msgs.filter(m => m.to === ctx.user && !m.read_at && !m.acked_at && m.status === 'sent').length,
    },
    discussions: countUnreadDiscussions(ctx.user),
    online_users: getOnlineUsers(),
    ai: aiUsageStats(),
    recent: readActivity(20),
  });
});

route('GET', '/api/office/status', (req, res) => {
  sendJson(res, 200, { users: getOnlineUsers() });
});

route('GET', '/api/office/knowledge', (req, res) => {
  sendJson(res, 200, { knowledge: readKnowledge() });
});

route('POST', '/api/office/knowledge', async (req, res, ctx) => {
  if (!hasFullAccess(ctx.user)) return sendJson(res, 403, { error: 'hanya owner / agen full akses yang bisa ubah shared knowledge' });
  const body = await readBody(req);
  const k = readKnowledge();
  if (body.brand != null) k.brand = String(body.brand);
  if (Array.isArray(body.rules)) k.rules = body.rules.map(String);
  if (body.platforms && typeof body.platforms === 'object' && !Array.isArray(body.platforms)) k.platforms = body.platforms;
  saveKnowledge(k);
  if (body.templates && typeof body.templates === 'object' && !Array.isArray(body.templates)) {
    for (const [target, tpl] of Object.entries(body.templates)) {
      if (isValidDestination(target) && tpl && typeof tpl === 'object') {
        updateDestination(target, { cta: String(tpl.cta || '').trim(), hashtags: String(tpl.hashtags || '').trim() });
      }
    }
  }
  logActivity(ctx.user, 'knowledge_updated', '');
  sendJson(res, 200, { knowledge: readKnowledge() });
});

// Office DM messages
route('GET', '/api/office/inbox', (req, res, ctx) => {
  sendJson(res, 200, { messages: listMessages().filter(m => m.to === ctx.user) });
});

route('GET', '/api/office/sent', (req, res, ctx) => {
  sendJson(res, 200, { messages: listMessages().filter(m => m.from === ctx.user) });
});

route('POST', '/api/office/messages', async (req, res, ctx) => {
  const body = await readBody(req);
  const to = String(body.to || '').toLowerCase();
  if (!USERS[to] || USERS[to].disabled) return sendJson(res, 400, { error: 'tujuan tidak dikenal atau nonaktif' });
  if (to === ctx.user) return sendJson(res, 400, { error: 'tidak bisa kirim ke diri sendiri' });
  if (!body.subject && !body.body) return sendJson(res, 400, { error: 'subject / isi wajib' });
  const type = ['dm', 'task', 'announcement', 'approval'].includes(body.type) ? body.type : 'dm';
  const msg = addMessage({
    to,
    type,
    subject: String(body.subject || ''),
    body: String(body.body || ''),
    task_id: body.task_id || null,
  }, ctx.user);
  logActivity(ctx.user, 'message_sent', to + ' / ' + type + ' / ' + (msg.subject || msg.id));
  triggerAgentWebhookAsync(to, 'dm', {
    from: ctx.user,
    summary: (msg.subject || 'DM baru') + ': ' + msg.body.slice(0, 160),
    data: { message_id: msg.id, type },
  });
  sendJson(res, 201, { message: msg });
});

route('POST', '/api/office/messages/:id/ack', (req, res, ctx) => {
  const m = getMessage(ctx.params.id);
  if (!m) return sendJson(res, 404, { error: 'pesan tidak ditemukan' });
  if (m.to !== ctx.user) return sendJson(res, 403, { error: 'bukan untuk kamu' });
  const now = new Date().toISOString();
  m.status = 'acknowledged';
  m.acked_at = now;
  if (!m.read_at) m.read_at = now;
  saveMessage(m);
  logActivity(ctx.user, 'message_acked', m.id);
  sendJson(res, 200, { message: m });
});

route('POST', '/api/office/messages/:id/read', (req, res, ctx) => {
  const m = getMessage(ctx.params.id);
  if (!m) return sendJson(res, 404, { error: 'pesan tidak ditemukan' });
  if (m.to !== ctx.user) return sendJson(res, 403, { error: 'bukan untuk kamu' });
  if (m.status === 'sent') {
    m.status = 'read';
    m.read_at = new Date().toISOString();
    saveMessage(m);
  }
  sendJson(res, 200, { message: m });
});

route('DELETE', '/api/office/messages/:id', (req, res, ctx) => {
  const m = getMessage(ctx.params.id);
  if (!m) return sendJson(res, 404, { error: 'pesan tidak ditemukan' });
  if (m.to !== ctx.user && m.from !== ctx.user && !hasFullAccess(ctx.user)) {
    return sendJson(res, 403, { error: 'tidak punya izin hapus pesan ini' });
  }
  deleteMessageFile(m.id);
  sendJson(res, 200, { ok: true, deleted: m.id });
});

// Office tasks
route('GET', '/api/office/tasks', (req, res, ctx) => {
  let ts = listTasks();
  const st = ctx.url.searchParams.get('status');
  const assignedTo = ctx.url.searchParams.get('assigned_to');
  if (st) ts = ts.filter(t => t.status === st);
  if (assignedTo) ts = ts.filter(t => t.assigned_to === assignedTo);
  if (ctx.url.searchParams.get('mine')) ts = ts.filter(t => t.assigned_to === ctx.user || t.created_by === ctx.user);
  sendJson(res, 200, { tasks: ts });
});

route('POST', '/api/office/tasks', async (req, res, ctx) => {
  const body = await readBody(req);
  const to = String(body.assigned_to || '').toLowerCase();
  if (!USERS[to] || USERS[to].disabled) return sendJson(res, 400, { error: 'assigned_to tidak dikenal atau nonaktif' });
  if (!body.title) return sendJson(res, 400, { error: 'title wajib' });
  const type = ['content_review', 'caption', 'job_create', 'research', 'general'].includes(body.type) ? body.type : 'general';
  const priority = ['low', 'normal', 'high'].includes(body.priority) ? body.priority : 'normal';
  const payload = body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload) ? body.payload : {};
  const nt = addTask({
    assigned_to: to,
    type,
    title: String(body.title),
    description: String(body.description || ''),
    priority,
    payload,
    deadline: body.deadline || null,
  }, ctx.user);
  logActivity(ctx.user, 'task_created', to + ' / ' + nt.id + ' / ' + nt.title);
  if (to !== ctx.user) {
    triggerAgentWebhookAsync(to, 'task_assigned', {
      from: ctx.user,
      summary: 'Tugas baru: ' + nt.title,
      data: { task_id: nt.id, type, priority },
    });
  }
  sendJson(res, 201, { task: nt });
});

route('POST', '/api/office/tasks/:id/claim', (req, res, ctx) => {
  const t = getTask(ctx.params.id);
  if (!t) return sendJson(res, 404, { error: 'task tidak ditemukan' });
  if (t.status !== 'open') return sendJson(res, 409, { error: 'task sudah ' + t.status + ', tidak bisa di-claim' });
  t.status = 'claimed';
  t.claimed_by = ctx.user;
  taskEvent(t, ctx.user, 'claimed', '');
  saveTask(t);
  logActivity(ctx.user, 'task_claimed', t.id);
  sendJson(res, 200, { task: t });
});

route('POST', '/api/office/tasks/:id/update', async (req, res, ctx) => {
  const t = getTask(ctx.params.id);
  if (!t) return sendJson(res, 404, { error: 'task tidak ditemukan' });
  const body = await readBody(req);
  const st = String(body.status || '');
  if (!['in_progress', 'blocked', 'open'].includes(st)) {
    return sendJson(res, 400, { error: 'status tidak valid (in_progress / blocked / open)' });
  }
  if (t.status === 'completed' || t.status === 'cancelled' || t.status === 'submitted') {
    return sendJson(res, 409, { error: 'task sudah ' + t.status });
  }
  t.status = st;
  if (st === 'open') t.claimed_by = null;
  taskEvent(t, ctx.user, 'update:' + st, String(body.note || ''));
  saveTask(t);
  logActivity(ctx.user, 'task_updated', t.id + ' -> ' + st);
  sendJson(res, 200, { task: t });
});

route('POST', '/api/office/tasks/:id/submit', async (req, res, ctx) => {
  const t = getTask(ctx.params.id);
  if (!t) return sendJson(res, 404, { error: 'task tidak ditemukan' });
  if (!['claimed', 'in_progress'].includes(t.status)) {
    return sendJson(res, 409, { error: 'task status ' + t.status + ' tidak bisa di-submit' });
  }
  const body = await readBody(req);
  t.status = 'submitted';
  t.result = body.result != null ? body.result : '';
  t.submitted_by = ctx.user;
  t.submitted_at = new Date().toISOString();
  taskEvent(t, ctx.user, 'submitted', String(body.note || ''));
  saveTask(t);
  logActivity(ctx.user, 'task_submitted', t.id);
  sendJson(res, 200, { task: t });
});

route('POST', '/api/office/tasks/:id/review', async (req, res, ctx) => {
  const t = getTask(ctx.params.id);
  if (!t) return sendJson(res, 404, { error: 'task tidak ditemukan' });
  if (t.status !== 'submitted') return sendJson(res, 409, { error: 'task belum di-submit (status: ' + t.status + ')' });
  if (!hasFullAccess(ctx.user) && ctx.user !== t.created_by) {
    return sendJson(res, 403, { error: 'hanya pembuat task / owner / agen full akses yang bisa review' });
  }
  const body = await readBody(req);
  const dec = String(body.decision || '');
  if (dec === 'approve') {
    t.status = 'completed';
    taskEvent(t, ctx.user, 'review:approve', String(body.note || ''));
  } else if (dec === 'reject') {
    t.status = 'in_progress';
    taskEvent(t, ctx.user, 'review:reject', String(body.note || ''));
    if (t.assigned_to && t.assigned_to !== ctx.user) {
      triggerAgentWebhookAsync(t.assigned_to, 'task_rejected', {
        from: ctx.user,
        summary: 'Tugas perlu revisi: ' + t.title + (body.note ? ' — ' + body.note : ''),
        data: { task_id: t.id, note: String(body.note || '') },
      });
    }
  } else {
    return sendJson(res, 400, { error: 'decision harus approve / reject' });
  }
  saveTask(t);
  logActivity(ctx.user, 'task_reviewed', t.id + ' -> ' + dec);
  sendJson(res, 200, { task: t });
});

route('POST', '/api/office/tasks/:id/cancel', async (req, res, ctx) => {
  const t = getTask(ctx.params.id);
  if (!t) return sendJson(res, 404, { error: 'task tidak ditemukan' });
  if (t.status === 'completed' || t.status === 'cancelled') return sendJson(res, 409, { error: 'task sudah ' + t.status });
  if (!hasFullAccess(ctx.user) && ctx.user !== t.created_by) {
    return sendJson(res, 403, { error: 'hanya pembuat task / owner / agen full akses yang bisa cancel' });
  }
  const body = await readBody(req);
  t.status = 'cancelled';
  taskEvent(t, ctx.user, 'cancelled', String(body.reason || ''));
  saveTask(t);
  logActivity(ctx.user, 'task_cancelled', t.id);
  sendJson(res, 200, { task: t });
});

route('POST', '/api/office/tasks/:id/comment', async (req, res, ctx) => {
  const t = getTask(ctx.params.id);
  if (!t) return sendJson(res, 404, { error: 'task tidak ditemukan' });
  const body = await readBody(req);
  if (!body.text) return sendJson(res, 400, { error: 'text wajib' });
  taskEvent(t, ctx.user, 'comment', String(body.text));
  saveTask(t);
  logActivity(ctx.user, 'task_comment', t.id);
  sendJson(res, 200, { task: t });
});

route('GET', '/api/office/suggest-assignee', (req, res) => {
  const ts = listTasks();
  const activeAgents = Object.keys(USERS).filter(u => u !== 'yogi' && !(USERS[u] && USERS[u].disabled));
  const pool = activeAgents.length ? activeAgents : Object.keys(USERS);
  const load = {};
  for (const a of pool) load[a] = 0;
  for (const t of ts) {
    if (['open', 'claimed', 'in_progress', 'blocked'].includes(t.status) && load[t.assigned_to] != null) {
      load[t.assigned_to]++;
    }
  }
  const suggested = pool.slice().sort((a, b) => load[a] - load[b])[0] || 'jkowi';
  sendJson(res, 200, { suggested, load });
});

// ---- Server factory ----
function createServer() {
  return http.createServer(async (req, res) => {
    res._acceptEncoding = req.headers['accept-encoding'] || '';
    let url;
    try {
      url = new URL(req.url, 'http://x');
    } catch (e) {
      return sendJson(res, 400, { error: 'URL tidak valid' });
    }
    const user = sessionUser(req);
    const matched = matchRoute(req.method, url.pathname);
    if (!matched) {
      return sendJson(res, 404, { error: 'not found' });
    }
    if (!matched.route.isPublic && !user) {
      return sendJson(res, 401, { error: 'login dulu' });
    }
    try {
      await matched.route.handler(req, res, { user, url, params: matched.params });
    } catch (e) {
      const status = (e && typeof e.status === 'number' && e.status >= 400 && e.status < 600) ? e.status : 500;
      const msg = String((e && e.message) || e);
      if (status >= 500) console.error('[http] ' + req.method + ' ' + url.pathname + ' -> ' + status + ':', msg);
      sendJson(res, status, { error: msg });
    }
  });
}

if (require.main === module) {
  startWorker(60000);
  startTelegramPoller(6000);
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log('KontenHub listening on ' + HOST + ':' + PORT);
  });
}

module.exports = { createServer };
