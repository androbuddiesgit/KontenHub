'use strict';

var meUser = null;
var mePerms = { full_access: false, can_approve: false, allow_self_approve: false };
function isAdminMe() { return meUser === 'yogi' || !!mePerms.full_access; }
function onFullAccessToggle(prefix) {
  var fa = document.getElementById(prefix + '-full-access');
  var ca = document.getElementById(prefix + '-can-approve');
  var sa = document.getElementById(prefix + '-self-approve');
  if (fa && fa.checked) {
    if (ca) ca.checked = true;
    if (sa) sa.checked = true;
  }
}
var videos = [], jobs = [], tasksCache = [], thumbnails = [], health = null;
var destinationsCache = [], agentsCache = [], channelsCache = ['umum', 'moodbyte', 'askhila'];
var contentBankCache = [];
var videoUsage = {}, videoMeta = {}, knowledgeCache = {};
var currentView = 'dashboard';
var activeSubtabs = { content: 'channels', schedule: 'queue', office: 'discussions' };
var currentChannel = 'umum';
var chatReplyTo = null; // { id, author, snippet }
var lastChatSig = '';
var currentDetailDestId = null;
var currentDetailAgent = null;
var pollTimer = null;

function hideBoot() {
  var el = document.getElementById('bootLoading');
  if (el) el.classList.add('hidden');
}

window.addEventListener('error', function (ev) {
  var msg = document.getElementById('bootMsg');
  if (msg) msg.textContent = 'Error script: ' + (ev && ev.message || 'tidak diketahui');
});

function showLoginScreen(msg) {
  hideBoot();
  meUser = null;
  mePerms = { full_access: false, can_approve: false, allow_self_approve: false };
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  document.body.classList.add('logged-out');
  document.getElementById('appView').classList.add('hidden');
  document.getElementById('loginView').classList.remove('hidden');
  if (msg) document.getElementById('lmsg').textContent = msg;
}

function api(p, o) {
  o = o || {};
  o.cache = 'no-store';
  return fetch(p, o).then(function (r) {
    if (r.status === 401 && p !== '/api/auth/login' && p !== '/api/auth/me') {
      showLoginScreen('Sesi berakhir — silakan login kembali.');
    }
    return r.text().then(function (txt) {
      try {
        return txt ? JSON.parse(txt) : {};
      } catch (e) {
        return { error: 'Respons server tidak valid (HTTP ' + r.status + ')' };
      }
    });
  });
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtSize(n) {
  if (n > 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n > 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}

function fmtAgo(ts) {
  if (!ts) return 'belum aktif';
  var diff = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (diff < 1) return 'baru saja';
  if (diff < 60) return diff + ' mnt lalu';
  var h = Math.floor(diff / 60);
  if (h < 24) return h + ' jam lalu';
  return Math.floor(h / 24) + ' hari lalu';
}

function fmtWib(iso, dateOnly) {
  if (!iso) return '—';
  var d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  var opts = dateOnly
    ? { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', year: 'numeric' }
    : { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false };
  try {
    return d.toLocaleString('id-ID', opts) + (dateOnly ? '' : ' WIB');
  } catch (e) {
    var w = new Date(d.getTime() + 7 * 3600 * 1000);
    return w.toISOString().slice(0, dateOnly ? 10 : 16).replace('T', ' ') + (dateOnly ? '' : ' WIB');
  }
}

function isFbTargetClient(target) {
  var t = String(target || '').toLowerCase();
  var d = destinationsCache.find(function (x) { return x.id === t; });
  if (d) return d.platform === 'facebook';
  return t.indexOf('fb-') === 0;
}

function isBloggerTargetClient(target) {
  var t = String(target || '').toLowerCase();
  var d = destinationsCache.find(function (x) { return x.id === t; });
  if (d) return d.platform === 'blogger';
  return t.indexOf('blogger-') === 0;
}

function canMeApproveJob(j) {
  if (!j) return false;
  if (isFbTargetClient(j.target) || isBloggerTargetClient(j.target)) {
    return meUser === 'yogi' || meUser === 'jkowi';
  }
  if (isAdminMe()) return true;
  if (meUser === 'vigay' && !isFbTargetClient(j.target) && !isBloggerTargetClient(j.target) && j.created_by === 'vigay') return true;
  return !!(mePerms.can_approve && (mePerms.allow_self_approve || j.created_by !== meUser));
}

function canMeRequestRevision(j) {
  return meUser === 'teddai' || canMeApproveJob(j);
}

function canMeUnapprove() {
  return meUser === 'yogi' || meUser === 'jkowi';
}

function badge(s) {
  var labels = {
    draft: 'draft', pending_approval: 'review', queued: 'antre',
    uploading: 'uploading…', scheduled_on_platform: 'terjadwal di platform',
    posted: 'posted', posted_unverified: 'unverified!',
    failed: 'gagal', cancelled: 'dibatalkan', dry_run_ok: 'dry run ok', posting: 'posting…',
    ready: 'Siap Tayang', revision: 'Butuh Revisi', archive: 'Arsip', raw: 'Belum ditandai',
    idea: 'idea', approved: 'approved', task: 'task', unverified: 'unverified', rejected: 'rejected',
  };
  var clsMap = { dry_run_ok: 'b-dry', posted_unverified: 'b-failed', approved: 'b-posted', task: 'b-queued', unverified: 'b-pending_approval', rejected: 'b-failed' };
  var cls = clsMap[s] || ('b-' + String(s || '').replace(/[^a-z0-9_]/gi, ''));
  return '<span class="badge ' + cls + '">' + esc(labels[s] || s) + '</span>';
}

function setBadge(id, count) {
  var el = document.getElementById(id);
  if (!el) return;
  if (count > 0) {
    el.textContent = count > 99 ? '99+' : String(count);
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

// ---- Navigation (6 main views + sub-tabs) ----
function showSubtab(group, sub) {
  activeSubtabs[group] = sub;
  var bar = document.querySelector('.subtabs[data-group="' + group + '"]');
  if (bar) {
    bar.querySelectorAll('button[data-subtab]').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-subtab') === sub);
    });
  }
  var map = {
    content: ['channels', 'videos', 'create', 'bank', 'outlier', 'ai'],
    schedule: ['queue', 'calendar'],
    office: ['discussions', 'agents', 'tasks', 'messages'],
  };
  (map[group] || []).forEach(function (s) {
    var el = document.getElementById('sub-' + group + '-' + s);
    if (el) el.classList.toggle('hidden', s !== sub);
  });
  if (group === 'content' && sub === 'channels') { loadDestinations(); loadAgents(); }
  if (group === 'content' && sub === 'videos') loadVideos();
  if (group === 'content' && sub === 'create') { loadDestinations(); loadVideos(); loadThumbnails(); loadKnowledge(); onTargetChange(); }
  if (group === 'content' && sub === 'bank') { loadDestinations(); loadAgents(); loadContentBank(); }
  if (group === 'content' && sub === 'ai') { loadDestinations(); loadAiUsage(); loadKnowledge(); }
  if (group === 'schedule' && sub === 'queue') { loadDestinations(); loadJobs(); loadThumbnails(); }
  if (group === 'schedule' && sub === 'calendar') loadCalendar();
  if (group === 'office' && sub === 'discussions') { loadAgents(); loadDiscussions(currentChannel, true); loadOfficeOverview(); }
  if (group === 'office' && sub === 'agents') { loadAgents(); loadDestinations(); }
  if (group === 'office' && sub === 'tasks') { loadDestinations(); loadAgents(); loadTasks(); }
  if (group === 'office' && sub === 'messages') { loadAgents(); loadMessages(); }
}

function showView(v, sub) {
  var alias = {
    channels: ['content', 'channels'],
    videos: ['content', 'videos'],
    create: ['content', 'create'],
    bank: ['content', 'bank'],
    ai: ['content', 'ai'],
    queue: ['schedule', 'queue'],
    calendar: ['schedule', 'calendar'],
    agents: ['office', 'agents'],
    tasks: ['office', 'tasks'],
  };
  if (alias[v]) { sub = alias[v][1]; v = alias[v][0]; }

  currentView = v;
  var views = ['dashboard', 'content', 'schedule', 'office', 'analytics', 'status'];
  views.forEach(function (x) {
    var el = document.getElementById('view-' + x);
    if (el) el.classList.toggle('hidden', x !== v);
  });
  document.querySelectorAll('.nav button').forEach(function (b) {
    b.classList.toggle('active', b.getAttribute('data-view') === v);
  });
  var titles = {
    dashboard: 'Dashboard',
    content: 'Manajemen Konten',
    schedule: 'Jadwal & Antrean',
    office: 'Kantor & Diskusi Tim',
    analytics: 'Analitik & Komentar',
    status: 'Pengaturan & Status',
  };
  document.getElementById('title').textContent = titles[v] || 'KontenHub';

  if (v === 'dashboard') { loadHealth(); loadJobs(); pollNotifications(); }
  else if (v === 'content') showSubtab('content', sub || activeSubtabs.content);
  else if (v === 'schedule') showSubtab('schedule', sub || activeSubtabs.schedule);
  else if (v === 'office') showSubtab('office', sub || activeSubtabs.office);
  else if (v === 'analytics') loadAnalytics(false);
  else if (v === 'status') { loadHealth(); loadTokenHealth(false); loadYtQuota(); loadAiUsage(); loadKnowledge(); loadTelegramStatus(); loadAgentSettings(); loadAiModelSettings(false); loadAiScheduleSettings(); }
}

document.querySelectorAll('.nav button').forEach(function (b) {
  b.addEventListener('click', function () { showView(b.getAttribute('data-view')); });
});
document.querySelectorAll('.subtabs').forEach(function (bar) {
  var group = bar.getAttribute('data-group');
  bar.querySelectorAll('button[data-subtab]').forEach(function (b) {
    b.addEventListener('click', function () { showSubtab(group, b.getAttribute('data-subtab')); });
  });
});

// ---- Global Delegated Click Actions ----
document.addEventListener('click', function (e) {
  var b = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
  if (!b) return;
  var act = b.getAttribute('data-act');
  var id = b.getAttribute('data-id');
  if (act === 'useVideo') useVideo(b.getAttribute('data-path'));
  else if (act === 'previewVideo') previewFromList(b.getAttribute('data-path'));
  else if (act === 'editVideoMeta') editVideoMeta(b.getAttribute('data-path'));
  else if (act === 'aiPrepVideo') aiPrepVideo(b.getAttribute('data-path'));
  else if (act === 'aiReviewJob') aiReviewJob(id);
  else if (act === 'postJob') postJob(id, b.getAttribute('data-live') === '1');
  else if (act === 'editJob') openEditJob(id);
  else if (act === 'approveJob') approveJob(id);
  else if (act === 'unapproveJob') unapproveJob(id);
  else if (act === 'reviseJob') reviseJob(id);
  else if (act === 'submitReviewJob') submitReviewJob(id);
  else if (act === 'retryJob') retryJob(id);
  else if (act === 'duplicateJob') duplicateJob(id);
  else if (act === 'cancelJob') cancelJob(id);
  else if (act === 'deleteJob') deleteJob(id);
  else if (act === 'ackMsg') ackMsg(id);
  else if (act === 'replyDm') prefillReplyDm(b.getAttribute('data-from'), b.getAttribute('data-subject'));
  else if (act === 'deleteMsg') deleteMsg(id);
  else if (act === 'replyDisc') setChatReply(id, b.getAttribute('data-author') || '', b.getAttribute('data-snippet') || '');
  else if (act === 'deleteDisc') deleteDiscussion(id);
  else if (act === 'openRef') openRef(b.getAttribute('data-ref-type'), b.getAttribute('data-ref-id'));
  else if (act === 'openDestDetail') openDestDetail(b.getAttribute('data-dest'));
  else if (act === 'openAgentDetail') openAgentDetail(b.getAttribute('data-agent'));
  else if (act === 'createJobForDest') createJobForDest(b.getAttribute('data-dest'));
  else if (act === 'genAgentToken') genAgentToken(b.getAttribute('data-agent'));
  else if (act === 'revokeAgentToken') revokeAgentToken(b.getAttribute('data-agent'));
  else if (act === 'saveAgentWebhook') saveAgentWebhook(b.getAttribute('data-agent'));
  else if (act === 'testAgentWebhook') testAgentWebhook(b.getAttribute('data-agent'));
  else if (act === 'claimTask') claimTask(id);
  else if (act === 'taskProgress') taskProgress(id);
  else if (act === 'taskSubmit') taskSubmit(id);
  else if (act === 'taskBlock') taskBlock(id);
  else if (act === 'taskApprove') taskApprove(id);
  else if (act === 'taskReject') taskReject(id);
  else if (act === 'taskCancel') taskCancel(id);
  else if (act === 'taskComment') taskComment(id);
  else if (act === 'taskToJob') taskToJob(id);
  else if (act === 'taskAiCopy') taskAiCopy(id);
  else if (act === 'cbApprove') cbApprove(id);
  else if (act === 'cbReject') cbReject(id);
  else if (act === 'cbToTask') cbToTask(id);
  else if (act === 'cbMarkProduced') cbMarkProduced(id);
  else if (act === 'cbDelete') cbDelete(id);
});

// ---- Notifications & Online Presence Polling ----
function renderPresence(users) {
  var html = (users || []).map(function (u) {
    return '<span class="presence-pill"><span class="dot' + (u.online ? ' on' : '') + '"></span><b>' + esc(u.user) + '</b> <span class="muted">' +
      (u.online ? 'online' : esc(fmtAgo(u.last_seen))) + '</span></span>';
  }).join('') || '<span class="muted">—</span>';
  var el1 = document.getElementById('dashPresence'); if (el1) el1.innerHTML = html;
  var el2 = document.getElementById('officePresence'); if (el2) el2.innerHTML = html;
}

function renderChannelBar(byCh) {
  var bar = document.getElementById('channelBar');
  if (!bar) return;
  var chs = channelsCache.length ? channelsCache : ['umum', 'moodbyte', 'askhila'];
  bar.innerHTML = chs.map(function (c) {
    var cnt = (byCh && byCh[c]) || 0;
    return '<button type="button" class="chat-ch-btn' + (c === currentChannel ? ' active' : '') + '" data-ch="' + esc(c) + '" onclick="switchChannel(\'' + esc(c) + '\')">' +
      '<span># ' + esc(c) + '</span>' +
      (cnt > 0 ? '<span class="tab-badge">' + (cnt > 99 ? '99+' : cnt) + '</span>' : '') +
      '</button>';
  }).join('');
  var addBtn = document.getElementById('btnAddChannel');
  if (addBtn) addBtn.classList.toggle('hidden', !isAdminMe());
}

function pollNotifications() {
  if (!meUser) return;
  api('/api/notifications/summary').then(function (d) {
    if (d.error) return;
    var schedCount = (d.pending_approvals || 0) + (d.failed_jobs || 0);
    var officeCount = (d.unread_dm || 0) + (d.unread_discussions || 0) + (d.open_tasks || 0);
    setBadge('badge-schedule', schedCount);
    setBadge('tab-badge-queue', schedCount);
    setBadge('badge-office', officeCount);
    setBadge('tab-badge-disc', d.unread_discussions || 0);
    setBadge('tab-badge-tasks', d.open_tasks || 0);
    setBadge('tab-badge-dm', d.unread_dm || 0);
    var byCh = d.unread_by_channel || {};
    if (Object.keys(byCh).length) {
      Object.keys(byCh).forEach(function (c) { if (channelsCache.indexOf(c) < 0) channelsCache.push(c); });
    }
    renderChannelBar(byCh);
    renderPresence(d.online_users || []);
    if (currentView === 'office' && activeSubtabs.office === 'discussions') {
      loadDiscussions(currentChannel, false, true);
    }
  }).catch(function () {});
}

// ---- Chat Tim Modern (Channel dinamis + Bubble + Reply Quote + Lampiran 📎 + Enter kirim) ----
function switchChannel(ch) {
  currentChannel = ch;
  lastChatSig = '';
  cancelChatReply();
  document.getElementById('d-ch-lbl').textContent = ch;
  renderChannelBar();
  loadDiscussions(ch, true);
}

function promptAddChannel() {
  var name = prompt('Nama channel diskusi baru (huruf kecil/angka/-, contoh: kisah-nusantara):', '');
  if (!name) return;
  api('/api/discussions/channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: name }),
  }).then(function (d) {
    if (d.channel) {
      channelsCache = d.channels || channelsCache;
      switchChannel(d.channel);
    } else {
      alert(d.error || 'gagal menambah channel');
    }
  });
}

function formatDiscText(txt) {
  return esc(txt || '').replace(/@([a-z0-9_-]{2,24})\b/gi, '<span class="mention">@$1</span>');
}

function fmtAuthor(a) {
  if (a === 'ai') return '<span class="badge b-submitted">🤖 Otak AI</span>';
  return '<b>' + esc(a) + '</b>';
}

function loadDiscussions(ch, markRead, silent) {
  var targetCh = ch || currentChannel;
  api('/api/discussions?channel=' + encodeURIComponent(targetCh)).then(function (d) {
    if (d.error) {
      if (!silent) document.getElementById('discussionFeed').innerHTML = '<div class="note">' + esc(d.error) + '</div>';
      return;
    }
    if (Array.isArray(d.channels) && d.channels.length) channelsCache = d.channels;
    var posts = d.posts || [];
    var byCh = d.unread_by_channel || {};
    renderChannelBar(byCh);

    var sig = targetCh + ':' + posts.length + ':' + (posts.length ? posts[posts.length - 1].id : '');
    if (silent && sig === lastChatSig) return;
    lastChatSig = sig;

    var feed = document.getElementById('discussionFeed');
    var byId = {};
    posts.forEach(function (p) { byId[p.id] = p; });

    if (!posts.length) {
      feed.innerHTML = '<p class="muted" style="text-align:center;margin:auto">Belum ada obrolan di #' + esc(targetCh) + '. Ketik pesan di bawah untuk mulai!</p>';
    } else {
      feed.innerHTML = posts.map(function (p) {
        var isMe = p.author === meUser;
        var isAi = p.author === 'ai';
        var rowCls = 'chat-row ' + (isMe ? 'me' : 'other') + (isAi ? ' ai' : '');
        var parent = p.parent_id ? byId[p.parent_id] : null;
        var quoteHtml = parent
          ? '<div class="chat-quote">↳ <b>' + esc(parent.author) + '</b>: ' + esc(String(parent.text || '').slice(0, 75)) + '</div>'
          : '';
        var refHtml = '';
        if (p.ref && p.ref.type) {
          var icon = p.ref.type === 'video' ? '🎬' : (p.ref.type === 'job' ? '📋' : '✅');
          refHtml = '<div><button type="button" class="ref-chip" data-act="openRef" data-ref-type="' + esc(p.ref.type) + '" data-ref-id="' + esc(p.ref.id) + '">' + icon + ' ' + esc(p.ref.label || p.ref.id) + ' ↗</button></div>';
        }
        var canDel = (p.author === meUser || isAdminMe());
        var timeStr = new Date(p.created_at).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
        var dateStr = new Date(p.created_at).toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });
        var snippet = String(p.text || '').replace(/\s+/g, ' ').slice(0, 60);
        return '<div class="' + rowCls + '">' +
          '<div class="chat-meta">' + (isMe ? '' : fmtAuthor(p.author)) +
          '<span>' + esc(dateStr + ' ' + timeStr) + '</span>' +
          '<span class="chat-actions">' +
          '<button type="button" class="chat-act-btn" title="Balas" data-act="replyDisc" data-id="' + esc(p.id) + '" data-author="' + esc(p.author) + '" data-snippet="' + esc(snippet) + '">↩</button>' +
          (canDel ? '<button type="button" class="chat-act-btn" title="Hapus" data-act="deleteDisc" data-id="' + esc(p.id) + '">×</button>' : '') +
          '</span></div>' +
          '<div class="chat-bubble">' + quoteHtml + formatDiscText(p.text) + refHtml + '</div>' +
          '</div>';
      }).join('');
      feed.scrollTop = feed.scrollHeight;
    }
    if (markRead && (byCh[targetCh] || 0) > 0) {
      api('/api/discussions/' + encodeURIComponent(targetCh) + '/read', { method: 'POST' })
        .then(function () { pollNotifications(); }).catch(function () {});
    }
  }).catch(function (e) {
    if (!silent) document.getElementById('discussionFeed').innerHTML = '<div class="note">Gagal memuat obrolan: ' + esc(e && e.message || e) + '</div>';
  });
}

function setChatReply(id, author, snippet) {
  chatReplyTo = { id: id, author: author, snippet: snippet };
  document.getElementById('chatReplyLabel').textContent = '↩ Membalas ' + author + ': "' + snippet + '"';
  document.getElementById('chatReplyBar').classList.remove('hidden');
  document.getElementById('d-text').focus();
}

function cancelChatReply() {
  chatReplyTo = null;
  var bar = document.getElementById('chatReplyBar');
  if (bar) bar.classList.add('hidden');
}

function toggleChatAttach() {
  var bar = document.getElementById('chatAttachBar');
  if (bar) bar.classList.toggle('hidden');
}

function onChatKeydown(ev) {
  if (ev.key === 'Enter' && !ev.shiftKey) {
    ev.preventDefault();
    postDiscussion();
  }
}

function insertMention(who) {
  var el = document.getElementById('d-text');
  el.value = (el.value ? el.value.trimEnd() + ' ' : '') + '@' + who + ' ';
  el.focus();
}

function onRefTypeChange() {
  var t = document.getElementById('d-ref-type').value;
  var sel = document.getElementById('d-ref-id');
  if (!t) { sel.classList.add('hidden'); sel.innerHTML = ''; return; }
  sel.classList.remove('hidden');
  if (t === 'video') {
    sel.innerHTML = videos.map(function (v) { return '<option value="' + esc(v.path) + '">' + esc(v.path) + '</option>'; }).join('') || '<option value="">(tidak ada video)</option>';
  } else if (t === 'job') {
    sel.innerHTML = jobs.map(function (j) { return '<option value="' + esc(j.id) + '">' + esc(j.id + ' — ' + (j.title || j.file)) + '</option>'; }).join('') || '<option value="">(tidak ada job)</option>';
  } else if (t === 'task') {
    api('/api/office/tasks').then(function (d) {
      tasksCache = d.tasks || [];
      sel.innerHTML = tasksCache.map(function (x) { return '<option value="' + esc(x.id) + '">' + esc(x.title + ' (' + x.status + ')') + '</option>'; }).join('') || '<option value="">(tidak ada tugas)</option>';
    });
  }
}

function postDiscussion() {
  var text = (document.getElementById('d-text').value || '').trim();
  if (!text) return;
  var refType = document.getElementById('d-ref-type').value;
  var refSel = document.getElementById('d-ref-id');
  var ref = null;
  if (refType && refSel.value) {
    var lbl = refSel.options[refSel.selectedIndex] ? refSel.options[refSel.selectedIndex].text : refSel.value;
    ref = { type: refType, id: refSel.value, label: lbl };
  }
  var payload = { channel: currentChannel, text: text, ref: ref };
  if (chatReplyTo && chatReplyTo.id) payload.parent_id = chatReplyTo.id;
  document.getElementById('dmsg').textContent = 'mengirim…';
  api('/api/discussions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(function (d) {
    if (d.post) {
      document.getElementById('d-text').value = '';
      document.getElementById('d-ref-type').value = '';
      onRefTypeChange();
      document.getElementById('chatAttachBar').classList.add('hidden');
      cancelChatReply();
      lastChatSig = '';
      document.getElementById('dmsg').textContent = d.ai_triggered ? '🤖 Otak AI mengetik…' : '';
      loadDiscussions(currentChannel, false);
      pollNotifications();
      if (d.ai_triggered) {
        setTimeout(function () { lastChatSig = ''; loadDiscussions(currentChannel, false); document.getElementById('dmsg').textContent = ''; }, 3500);
        setTimeout(function () { lastChatSig = ''; loadDiscussions(currentChannel, false); }, 7500);
      }
    } else {
      document.getElementById('dmsg').textContent = d.error || 'gagal';
    }
  }).catch(function (e) { document.getElementById('dmsg').textContent = 'Gagal: ' + (e.message || e); });
}

function deleteDiscussion(id) {
  if (!confirm('Hapus pesan ini?')) return;
  api('/api/discussions/' + encodeURIComponent(id), { method: 'DELETE' })
    .then(function () { lastChatSig = ''; loadDiscussions(currentChannel, false); pollNotifications(); });
}

function openRef(type, id) {
  if (type === 'video') {
    showView('content', 'videos');
    setTimeout(function () { previewFromList(id); }, 250);
  } else if (type === 'job') {
    showView('schedule', 'queue');
    document.getElementById('q-search').value = id;
    renderJobs();
  } else if (type === 'task') {
    showView('office', 'tasks');
  }
}

// ---- Office Overview & DM ----
function loadOfficeOverview() {
  api('/api/office/overview').then(function (d) {
    if (d.error) { document.getElementById('officeOverview').textContent = 'Gagal memuat: ' + d.error; return; }
    var t = d.tasks || {}, j = d.jobs || {}, m = d.messages || {};
    var ts = t.by_status || {}, ta = t.by_agent || {};
    var html = '<div><b>Tugas:</b> ' + (t.total || 0) + ' total';
    Object.keys(ts).forEach(function (k) { html += ' · ' + esc(k) + ' ' + esc(ts[k]); });
    html += '</div><div><b>Per agen:</b> ' + (Object.keys(ta).map(function (a) { return esc(a) + ' ' + ta[a].completed + '/' + ta[a].total + ' selesai'; }).join(', ') || '—') + '</div>';
    html += '<div><b>Job posting:</b> ' + (j.total || 0) + ' total';
    Object.keys(j.by_status || {}).forEach(function (k) { html += ' · ' + esc(k) + ' ' + esc(j.by_status[k]); });
    html += '</div><div><b>Pesan DM:</b> ' + (m.total || 0) + ' total · ' + (m.unread || 0) + ' belum dibaca</div>';
    html += '<div style="margin-top:6px"><b>Aktivitas terbaru:</b></div>';
    html += (d.recent || []).slice(0, 8).map(function (e) {
      return '<div class="muted">' + esc(new Date(e.at).toLocaleString('id-ID')) + ' · <b>' + esc(e.by) + '</b> ' + esc(e.type) + ' ' + esc(e.detail || '') + '</div>';
    }).join('') || '<div class="muted">Belum ada aktivitas.</div>';
    document.getElementById('officeOverview').innerHTML = html;
    if (d.online_users) renderPresence(d.online_users);
  }).catch(function () { document.getElementById('officeOverview').textContent = 'Gagal memuat ringkasan.'; });
}

function loadMessages() {
  api('/api/office/inbox').then(function (d) {
    var ms = d.messages || [];
    document.getElementById('officeInbox').innerHTML = ms.length ? ms.map(function (m) {
      return '<div class="card" style="margin:8px 0"><b>' + esc(m.subject || '(tanpa subject)') + '</b> ' + badge(m.status) +
        '<br><span class="muted">dari ' + esc(m.from) + ' · ' + esc(m.type) + ' · ' + esc(new Date(m.created_at).toLocaleString('id-ID')) + '</span>' +
        '<div style="white-space:pre-wrap;margin:6px 0">' + esc(m.body || '') + '</div><div class="row">' +
        (m.status !== 'acknowledged'
          ? '<button class="ghost" data-act="ackMsg" data-id="' + esc(m.id) + '">✓ Tandai dibaca (ACK)</button>'
          : '<span class="muted">di-ACK ' + esc(new Date(m.acked_at).toLocaleString('id-ID')) + '</span>') +
        (m.from && m.from !== 'system' ? '<button class="ghost" data-act="replyDm" data-from="' + esc(m.from) + '" data-subject="' + esc(m.subject || '') + '">↩ Balas</button>' : '') +
        '<button class="danger" data-act="deleteMsg" data-id="' + esc(m.id) + '">Hapus</button></div></div>';
    }).join('') : '<div class="muted">Inbox kosong.</div>';
  }).catch(function (e) {
    document.getElementById('officeInbox').innerHTML = '<div class="note">Gagal memuat inbox: ' + esc(e && e.message || e) + '</div>';
  });

  api('/api/office/sent').then(function (d) {
    var ms = d.messages || [];
    document.getElementById('officeSent').innerHTML = ms.length ? ms.map(function (m) {
      return '<div class="card" style="margin:8px 0"><b>' + esc(m.subject || '(tanpa subject)') + '</b> ' + badge(m.status) +
        '<br><span class="muted">ke ' + esc(m.to) + ' · ' + esc(m.type) + ' · ' + esc(new Date(m.created_at).toLocaleString('id-ID')) + '</span>' +
        '<div style="white-space:pre-wrap;margin:6px 0">' + esc(m.body || '') + '</div>' +
        '<button class="danger" data-act="deleteMsg" data-id="' + esc(m.id) + '">Hapus</button></div>';
    }).join('') : '<div class="muted">Belum ada pesan terkirim.</div>';
  }).catch(function (e) {
    document.getElementById('officeSent').innerHTML = '<div class="note">Gagal memuat terkirim: ' + esc(e && e.message || e) + '</div>';
  });
}

function prefillReplyDm(from, subj) {
  document.getElementById('o-to').value = from;
  document.getElementById('o-subject').value = subj.startsWith('Re:') ? subj : ('Re: ' + subj);
  document.getElementById('o-body').focus();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function sendOfficeMsg() {
  var body = {
    to: document.getElementById('o-to').value,
    type: document.getElementById('o-type').value,
    subject: document.getElementById('o-subject').value,
    body: document.getElementById('o-body').value,
  };
  document.getElementById('omsg').textContent = 'mengirim…';
  api('/api/office/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (d) {
    if (d.message) {
      document.getElementById('omsg').textContent = 'Terkirim ke ' + d.message.to + '.';
      document.getElementById('o-subject').value = '';
      document.getElementById('o-body').value = '';
      loadMessages();
      pollNotifications();
    } else {
      document.getElementById('omsg').textContent = d.error || 'gagal';
    }
  }).catch(function (e) { document.getElementById('omsg').textContent = 'Gagal: ' + (e.message || e); });
}

function ackMsg(id) {
  api('/api/office/messages/' + encodeURIComponent(id) + '/ack', { method: 'POST' })
    .then(function () { loadMessages(); pollNotifications(); })
    .catch(function (e) { alert('Gagal ACK pesan: ' + (e.message || e)); });
}

function deleteMsg(id) {
  if (!confirm('Hapus pesan ini?')) return;
  api('/api/office/messages/' + encodeURIComponent(id), { method: 'DELETE' })
    .then(function () { loadMessages(); pollNotifications(); });
}

// ---- Calendar ----
var calCur = new Date();
calCur.setDate(1);
function calShift(d) { calCur.setMonth(calCur.getMonth() + d); loadCalendar(); }

function localDateStr(dateObj) {
  return dateObj.getFullYear() + '-' + String(dateObj.getMonth() + 1).padStart(2, '0') + '-' + String(dateObj.getDate()).padStart(2, '0');
}

function loadCalendar() {
  var ym = calCur.getFullYear() + '-' + String(calCur.getMonth() + 1).padStart(2, '0');
  document.getElementById('calMonth').textContent = calCur.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
  api('/api/calendar?month=' + encodeURIComponent(ym)).then(function (d) {
    if (d.error) { document.getElementById('calGrid').innerHTML = '<div class="note">Gagal memuat kalender: ' + esc(d.error) + '</div>'; return; }
    var byDay = {};
    (d.jobs || []).forEach(function (j) { (byDay[j.date] = byDay[j.date] || []).push(j); });
    var first = new Date(calCur.getFullYear(), calCur.getMonth(), 1);
    var startDay = (first.getDay() + 6) % 7;
    var days = new Date(calCur.getFullYear(), calCur.getMonth() + 1, 0).getDate();
    var html = '<div style="display:grid;grid-template-columns:repeat(7,1fr);gap:4px;font-size:12px">';
    ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'].forEach(function (x) {
      html += '<div style="text-align:center;font-weight:700;color:var(--muted)">' + x + '</div>';
    });
    for (var i = 0; i < startDay; i++) html += '<div></div>';
    var today = d.today || localDateStr(new Date());
    for (var day = 1; day <= days; day++) {
      var ds = ym + '-' + String(day).padStart(2, '0');
      var js = byDay[ds] || [];
      var isToday = ds === today;
      html += '<div style="border:1px solid var(--border);border-radius:8px;padding:4px;min-height:44px;' +
        (isToday ? 'background:var(--orange);color:#fff;' : '') + '"><b>' + day + '</b>' +
        js.map(function (j) {
          var title = j.title || '';
          return '<div class="cal-job" style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="' + esc(title) + '">' +
            esc(j.status === 'posted' ? '✓ ' : '⏰ ') + esc(title.length > 18 ? title.slice(0, 18) + '…' : title) + '</div>';
        }).join('') + '</div>';
    }
    html += '</div>';
    document.getElementById('calGrid').innerHTML = html;

    var upcoming = d.upcoming || [];
    document.getElementById('calUpcoming').innerHTML = upcoming.length
      ? upcoming.map(function (j) {
          var wibLbl = j.scheduled_at_wib ? fmtWib(j.scheduled_at_wib) : esc(j.date);
          return '<div style="padding:4px 0">' + esc(wibLbl) + ' · <b>' + esc(j.title) + '</b> → ' + esc(j.target) + ' · ' + badge(j.status) +
            (j.url ? ' · <a href="' + esc(j.url) + '" target="_blank" rel="noopener">lihat ↗</a>' : '') + '</div>';
        }).join('')
      : '<div class="muted">Tidak ada job terjadwal 7 hari ke depan.</div>';
  }).catch(function (e) {
    document.getElementById('calGrid').innerHTML = '<div class="note">Gagal memuat kalender: ' + esc(e && e.message || e) + '</div>';
  });
}

// ---- Analytics & FB/YT Comments ----
function loadAnalytics(force) {
  var tbl = document.getElementById('analyticsTable');
  tbl.innerHTML = '<p class="muted">memuat statistik…</p>';
  if (force) document.getElementById('commentsPanel').innerHTML = '';
  api('/api/analytics' + (force ? '?refresh=1' : '')).then(function (d) {
    if (d.error) { tbl.innerHTML = '<p class="muted">Gagal memuat analitik: ' + esc(d.error) + '</p>'; return; }
    var rows = d.rows || [];
    document.getElementById('analyticsMeta').textContent = d.fetched_at ? ('diperbarui ' + new Date(d.fetched_at).toLocaleString('id-ID')) : '';
    var t = d.totals || {};
    document.getElementById('analyticsSummary').innerHTML =
      '<div class="stats">' +
      '<div class="stat"><b>' + (t.fb_views || 0) + '</b><span>Views FB</span></div>' +
      '<div class="stat"><b>' + (t.yt_views || 0) + '</b><span>Views YT</span></div>' +
      '<div class="stat"><b>' + (t.posted || 0) + '</b><span>Video terposting</span></div>' +
      '</div>';
    if (!rows.length) {
      tbl.innerHTML = '<p class="muted">Belum ada video terposting.</p>';
      document.getElementById('ytReauth').innerHTML = '';
      document.getElementById('commentsPanel').innerHTML = '';
      return;
    }
    tbl.innerHTML = '<div class="tbl-wrap"><table><tr><th>Judul</th><th>Target</th><th>Views</th><th>Likes</th><th>Komen</th><th>Tayang</th><th></th></tr>' +
      rows.map(function (r) {
        var stat = r.needs_reauth
          ? '<span class="badge b-queued">butuh re-auth</span>'
          : (r.error ? '<span class="muted" title="' + esc(r.error) + '">error</span>' : (r.views == null ? '—' : r.views));
        var cBtn = '';
        var isFbTarget = String(r.target || '').startsWith('fb-');
        if (r.post_id && isFbTarget) {
          cBtn = ' <button class="ghost" data-comments-plat="fb" data-comments-ch="' + esc(r.target) + '" data-comments-id="' + esc(r.post_id) + '" data-comments-title="' + esc(r.title) + '">💬 Komentar</button>';
        } else if (r.post_id) {
          cBtn = ' <button class="ghost" data-comments-plat="yt" data-comments-ch="' + esc(r.target) + '" data-comments-id="' + esc(r.post_id) + '" data-comments-title="' + esc(r.title) + '">💬 Komentar</button>';
        }
        return '<tr><td>' + esc(r.title) + '</td><td>' + esc(r.target) + '</td><td>' + stat + '</td><td>' +
          (r.likes == null ? '—' : r.likes) + '</td><td>' + (r.comments == null ? '—' : r.comments) + '</td><td>' +
          (r.posted_at ? esc(new Date(r.posted_at).toLocaleDateString('id-ID')) : '—') + '</td><td>' +
          (r.url ? '<a href="' + esc(r.url) + '" target="_blank" rel="noopener">Buka ↗</a>' : '') + cBtn + '</td></tr>';
      }).join('') + '</table></div>';
    var needReauth = rows.some(function (r) { return r.needs_reauth; });
    renderYtReauthBox(needReauth);
  }).catch(function (e) { tbl.innerHTML = '<p class="muted">Gagal memuat analitik: ' + esc(e && e.message || e) + '</p>'; });
}

function renderYtReauthBox(show) {
  document.getElementById('ytReauth').innerHTML = show
    ? '<div class="note"><b>Perlu Re-auth YouTube</b> — untuk membaca statistik atau membalas komentar YT.<br>' +
      '<button class="ghost" onclick="ytReauthUrl(\'moodbyte\')">Re-auth YT MoodByte</button> ' +
      '<button class="ghost" onclick="ytReauthUrl(\'askhila\')">Re-auth YT Askhila</button>' +
      '<div id="ytAuthLink" style="margin-top:8px"></div></div>'
    : '';
}

document.addEventListener('click', function (e) {
  var t = e.target && e.target.closest ? e.target.closest('[data-comments-plat],[data-reply-plat],[data-ai-reply],[data-comments-close]') : null;
  if (!t) return;
  if (t.hasAttribute('data-comments-close')) { document.getElementById('commentsPanel').innerHTML = ''; return; }
  if (t.hasAttribute('data-comments-plat')) {
    loadComments(t.getAttribute('data-comments-plat'), t.getAttribute('data-comments-id'), t.getAttribute('data-comments-title') || '', t.getAttribute('data-comments-ch') || 'moodbyte');
    return;
  }
  if (t.hasAttribute('data-ai-reply')) {
    suggestAiCommentReply(t.getAttribute('data-ai-reply'), t.getAttribute('data-ai-ch') || 'moodbyte', t.getAttribute('data-ai-title') || '', t.getAttribute('data-ai-comment') || '');
    return;
  }
  if (t.hasAttribute('data-reply-plat')) {
    replyComment(t.getAttribute('data-reply-plat'), t.getAttribute('data-reply-id'), t.getAttribute('data-reply-ch') || 'moodbyte');
  }
});

function loadComments(plat, videoId, title, channel) {
  var box = document.getElementById('commentsPanel');
  var label = plat === 'fb' ? 'Facebook' : ('YouTube (' + channel + ')');
  box.innerHTML = '<div class="card"><b>Komentar ' + esc(label) + ' — ' + esc(title) + '</b><p class="muted">memuat…</p></div>';
  var url = plat === 'fb'
    ? ('/api/fb/comments?video_id=' + encodeURIComponent(videoId) + '&target=' + encodeURIComponent(channel || 'fb-moodbyte'))
    : ('/api/yt/comments?video_id=' + encodeURIComponent(videoId) + '&channel=' + encodeURIComponent(channel));
  api(url).then(function (d) {
    if (d.error) {
      box.innerHTML = '<div class="card"><b>Komentar ' + esc(label) + ' — ' + esc(title) + '</b> <button class="ghost" data-comments-close="1">Tutup</button><p class="muted">Gagal memuat: ' + esc(d.error) + '</p></div>';
      if (d.needs_reauth) renderYtReauthBox(true);
      return;
    }
    var cs = d.comments || [];
    var h = '<div class="card"><b>Komentar ' + esc(label) + ' — ' + esc(title) + '</b> <span class="muted">(' + cs.length + ')</span> <button class="ghost" data-comments-close="1">Tutup</button>';
    if (!cs.length) { h += '<p class="muted">Belum ada komentar di video ini.</p>'; }
    cs.forEach(function (c) {
      var author = plat === 'fb' ? (c.from && c.from.name || '?') : (c.author || '?');
      h += '<div style="border-top:1px solid #eee;padding:8px 0"><b>' + esc(author) + '</b> <span class="muted">' +
        (c.created_time ? esc(new Date(c.created_time).toLocaleString('id-ID')) : '') + '</span><div>' + esc(c.message || '') + '</div>' +
        '<div style="margin-top:6px"><input data-reply-input="' + esc(c.id) + '" placeholder="Balas komentar…" style="width:100%">' +
        '<div class="row" style="margin-top:6px">' +
        '<button class="primary" data-reply-plat="' + esc(plat) + '" data-reply-ch="' + esc(channel) + '" data-reply-id="' + esc(c.id) + '">Balas</button>' +
        '<button class="ghost" data-ai-reply="' + esc(c.id) + '" data-ai-ch="' + esc(plat === 'fb' ? 'moodbyte' : channel) + '" data-ai-title="' + esc(title) + '" data-ai-comment="' + esc(c.message || '') + '">✨ Saran AI</button>' +
        '<span class="muted" data-reply-msg="' + esc(c.id) + '"></span></div></div></div>';
    });
    h += '</div>';
    box.innerHTML = h;
  }).catch(function (e) { box.innerHTML = '<div class="card"><b>Komentar — ' + esc(title) + '</b><p class="muted">Gagal memuat: ' + esc(e && e.message || e) + '</p></div>'; });
}

function findByAttr(attr, val) {
  var els = document.querySelectorAll('[' + attr + ']');
  for (var i = 0; i < els.length; i++) {
    if (els[i].getAttribute(attr) === val) return els[i];
  }
  return null;
}

function suggestAiCommentReply(commentId, channel, videoTitle, commentText) {
  var inp = findByAttr('data-reply-input', commentId);
  var msg = findByAttr('data-reply-msg', commentId);
  if (msg) msg.textContent = 'AI menyusun saran balasan…';
  api('/api/ai/suggest-reply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: channel, video_title: videoTitle, comment: commentText }),
  }).then(function (d) {
    if (d.reply) {
      if (inp) { inp.value = d.reply; inp.focus(); }
      if (msg) msg.textContent = 'Saran siap (cek lalu klik Balas).';
    } else if (msg) {
      msg.textContent = 'Gagal: ' + (d.error || '');
    }
  }).catch(function (e) { if (msg) msg.textContent = 'Gagal: ' + (e.message || e); });
}

function replyComment(plat, commentId, channel) {
  var inp = findByAttr('data-reply-input', commentId);
  var msg = findByAttr('data-reply-msg', commentId);
  var text = inp ? inp.value.trim() : '';
  if (!text) { if (msg) msg.textContent = 'tulis dulu balasannya'; return; }
  if (msg) msg.textContent = 'mengirim…';
  var url = plat === 'fb'
    ? ('/api/fb/comments/' + encodeURIComponent(commentId) + '/reply')
    : ('/api/yt/comments/' + encodeURIComponent(commentId) + '/reply');
  var payload = plat === 'fb' ? { target: channel || 'fb-moodbyte', message: text } : { channel: channel, message: text };
  api(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(function (d) {
    if (d.ok) { if (msg) msg.textContent = 'terkirim ✓'; if (inp) inp.value = ''; }
    else {
      if (msg) msg.textContent = 'Gagal: ' + (d.error || '');
      if (d.needs_reauth) renderYtReauthBox(true);
    }
  }).catch(function (e) { if (msg) msg.textContent = 'Gagal: ' + (e.message || e); });
}

function ytReauthUrl(channel) {
  api('/api/analytics/yt-auth-url?channel=' + encodeURIComponent(channel)).then(function (d) {
    if (d.error) { document.getElementById('ytAuthLink').textContent = 'Gagal: ' + d.error; return; }
    document.getElementById('ytAuthLink').innerHTML =
      '<div>1. Buka link ini (pilih akun ' + (channel === 'askhila' ? 'xzvf6661 (Askhila)' : 'xzvfblogger (MoodByte)') + ', izinkan):<br>' +
      '<a href="' + esc(d.url) + '" target="_blank" rel="noopener">' + esc(d.url) + '</a></div>' +
      '<div style="margin-top:8px">2. Setelah di-redirect ke localhost, salin URL atau nilai <b>code</b>-nya, lalu tempel di bawah:<br>' +
      '<input id="ytAuthCode" placeholder="code=..." style="width:100%">' +
      '<button class="primary" style="margin-top:6px" onclick="ytReauthSubmit(\'' + esc(channel) + '\')">Simpan Token Baru</button> ' +
      '<span id="ytAuthMsg" class="muted"></span></div>';
  });
}

function ytReauthSubmit(channel) {
  var raw = (document.getElementById('ytAuthCode').value || '').trim();
  var m = raw.match(/[?&]code=([^&]+)/);
  var code = m ? decodeURIComponent(m[1]) : raw.replace(/^code=/, '');
  if (!code) { document.getElementById('ytAuthMsg').textContent = 'tempel dulu code-nya'; return; }
  api('/api/analytics/yt-auth-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: channel, code: code }),
  }).then(function (d) {
    document.getElementById('ytAuthMsg').textContent = d.ok ? 'Berhasil — token tersimpan. Refresh analitik.' : 'Gagal: ' + (d.error || '');
    if (d.ok) loadAnalytics(true);
  }).catch(function (e) { document.getElementById('ytAuthMsg').textContent = 'Gagal: ' + (e.message || e); });
}

// ---- Tasks ----
function loadTasks() {
  var f = document.getElementById('t-filter').value;
  api('/api/office/tasks' + (f ? '?status=' + encodeURIComponent(f) : '')).then(function (d) {
    var ts = d.tasks || [];
    tasksCache = ts;
    document.getElementById('taskList').innerHTML = ts.length ? ts.map(function (t) {
      var h = '<div class="card" style="margin:8px 0"><b>' + esc(t.title) + '</b> ' + badge(t.status) + ' <span class="badge">' + esc(t.type) + '</span>' +
        '<br><span class="muted">' + esc(t.created_by) + ' → ' + esc(t.assigned_to) + ' · ' + esc(t.priority) + ' · ' + esc(new Date(t.created_at).toLocaleString('id-ID')) +
        (t.deadline ? ' · deadline ' + esc(new Date(t.deadline).toLocaleString('id-ID')) : '') + '</span>' +
        '<div>' + esc(t.description || '') + '</div>';
      if (t.result) h += '<div><b>Hasil:</b> ' + esc(typeof t.result === 'string' ? t.result : JSON.stringify(t.result)) + '</div>';
      if (t.history && t.history.length) {
        h += '<div style="margin-top:6px">' + t.history.slice(-4).map(function (ev) {
          return '<div class="muted">' + esc(new Date(ev.at).toLocaleString('id-ID')) + ' · <b>' + esc(ev.by) + '</b> ' + esc(ev.action) + (ev.note ? ' — ' + esc(ev.note) : '') + '</div>';
        }).join('') + '</div>';
      }
      h += '<div style="margin-top:6px" class="row">';
      if (t.status === 'open') h += '<button class="ghost" data-act="claimTask" data-id="' + esc(t.id) + '">Ambil (Claim)</button>';
      if (t.status === 'claimed') h += '<button class="ghost" data-act="taskProgress" data-id="' + esc(t.id) + '">Mulai Kerjakan</button>';
      if (t.status === 'blocked') h += '<button class="ghost" data-act="taskProgress" data-id="' + esc(t.id) + '">Lanjutkan</button>';
      if (t.status === 'claimed' || t.status === 'in_progress') {
        h += '<button class="ghost" data-act="taskAiCopy" data-id="' + esc(t.id) + '">✨ Deskripsi AI</button>' +
          '<button class="ghost" data-act="taskSubmit" data-id="' + esc(t.id) + '">Serahkan Hasil</button>' +
          '<button class="ghost" data-act="taskBlock" data-id="' + esc(t.id) + '">Blocked</button>';
      }
      if (t.status === 'submitted') {
        h += '<button class="success" data-act="taskApprove" data-id="' + esc(t.id) + '">Setujui</button>' +
          '<button class="ghost" data-act="taskReject" data-id="' + esc(t.id) + '">Tolak / Revisi</button>';
      }
      if (t.status === 'completed' && t.type === 'job_create') {
        h += '<button class="ghost" data-act="taskToJob" data-id="' + esc(t.id) + '">Buat Job Posting</button>';
      }
      h += '<button class="ghost" data-act="taskComment" data-id="' + esc(t.id) + '">Komentar</button>';
      if (t.status !== 'completed' && t.status !== 'cancelled') {
        h += '<button class="danger" data-act="taskCancel" data-id="' + esc(t.id) + '">Batalkan</button>';
      }
      h += '</div></div>';
      return h;
    }).join('') : '<div class="muted">Tidak ada tugas.</div>';
  }).catch(function (e) {
    document.getElementById('taskList').innerHTML = '<div class="note">Gagal memuat tugas: ' + esc(e && e.message || e) + '</div>';
  });
}

function createTask() {
  var dl = document.getElementById('t-deadline').value;
  var body = {
    assigned_to: document.getElementById('t-to').value,
    type: document.getElementById('t-type').value,
    title: document.getElementById('t-title').value,
    description: document.getElementById('t-desc').value,
    priority: document.getElementById('t-prio').value,
    deadline: dl ? new Date(dl).toISOString() : null,
  };
  document.getElementById('tmsg').textContent = 'membuat…';
  api('/api/office/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (d) {
    if (d.task) {
      document.getElementById('tmsg').textContent = 'Tugas ' + d.task.id + ' dibuat untuk ' + d.task.assigned_to + '.';
      document.getElementById('t-title').value = '';
      document.getElementById('t-desc').value = '';
      loadTasks();
      pollNotifications();
    } else {
      document.getElementById('tmsg').textContent = d.error || 'gagal';
    }
  }).catch(function (e) { document.getElementById('tmsg').textContent = 'Gagal: ' + (e.message || e); });
}

function taskPost(path, payload) {
  var opts = { method: 'POST' };
  if (payload) { opts.headers = { 'Content-Type': 'application/json' }; opts.body = JSON.stringify(payload); }
  api(path, opts).then(function (d) {
    if (d.error) alert('Gagal: ' + d.error);
    loadTasks();
    pollNotifications();
  }).catch(function (e) { alert('Gagal: ' + (e.message || e)); });
}

function claimTask(id) { taskPost('/api/office/tasks/' + encodeURIComponent(id) + '/claim'); }
function taskProgress(id) { taskPost('/api/office/tasks/' + encodeURIComponent(id) + '/update', { status: 'in_progress' }); }
function taskBlock(id) { var n = prompt('Alasan blocked:', ''); if (n === null) return; taskPost('/api/office/tasks/' + encodeURIComponent(id) + '/update', { status: 'blocked', note: n }); }
function taskSubmit(id) { var r = prompt('Hasil / ringkasan pekerjaan:', ''); if (r === null) return; taskPost('/api/office/tasks/' + encodeURIComponent(id) + '/submit', { result: r }); }
function taskApprove(id) { taskPost('/api/office/tasks/' + encodeURIComponent(id) + '/review', { decision: 'approve' }); }
function taskReject(id) { var n = prompt('Alasan tolak / yang perlu direvisi:', ''); if (n === null) return; taskPost('/api/office/tasks/' + encodeURIComponent(id) + '/review', { decision: 'reject', note: n }); }
function taskCancel(id) { var n = prompt('Alasan batal:', ''); if (n === null) return; taskPost('/api/office/tasks/' + encodeURIComponent(id) + '/cancel', { reason: n }); }
function taskComment(id) { var c = prompt('Komentar / feedback:', ''); if (!c) return; taskPost('/api/office/tasks/' + encodeURIComponent(id) + '/comment', { text: c }); }

function suggestAssignee() {
  api('/api/office/suggest-assignee').then(function (d) {
    if (d.error) { document.getElementById('tsug').textContent = d.error; return; }
    document.getElementById('t-to').value = d.suggested;
    document.getElementById('tsug').textContent = 'Disarankan: ' + d.suggested + ' (beban: jkowi ' + d.load.jkowi + ', vigay ' + d.load.vigay + ' tugas aktif).';
  }).catch(function (e) { document.getElementById('tsug').textContent = 'Gagal: ' + (e.message || e); });
}

function taskToJob(id) {
  api('/api/office/tasks').then(function (d) {
    var t = (d.tasks || []).find(function (x) { return x.id === id; });
    if (!t) return;
    var p = t.payload || {};
    showView('content', 'create');
    if (p.file) document.getElementById('f-file').value = p.file;
    if (p.target) setSelectedTargets([p.target]);
    if (p.title) document.getElementById('f-title').value = p.title;
    if (p.caption) document.getElementById('f-caption').value = p.caption;
    onTargetChange();
  });
}

// ---- Auth ----
function login() {
  document.getElementById('lmsg').textContent = 'masuk…';
  api('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: document.getElementById('lu').value,
      password: document.getElementById('lp').value,
    }),
  }).then(function (d) {
    if (d.ok) {
      meUser = d.user;
      mePerms = { full_access: !!d.full_access, can_approve: !!d.can_approve, allow_self_approve: !!d.allow_self_approve };
      document.getElementById('lmsg').textContent = '';
      enterApp();
    } else {
      document.getElementById('lmsg').textContent = d.error || 'gagal login';
    }
  }).catch(function (e) { document.getElementById('lmsg').textContent = 'Gagal: ' + (e.message || e); });
}

function logout() {
  api('/api/auth/logout', { method: 'POST' }).then(function () { location.reload(); });
}

function enterApp() {
  hideBoot();
  document.body.classList.remove('logged-out');
  document.getElementById('loginView').classList.add('hidden');
  document.getElementById('appView').classList.remove('hidden');
  document.getElementById('who').textContent = meUser;
  var wm = document.getElementById('whoMobile');
  if (wm) wm.textContent = meUser;
  loadHealth();
  loadDestinations();
  loadAgents();
  loadVideos();
  loadJobs();
  loadKnowledge();
  pollNotifications();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(function () {
    if (document.visibilityState === 'visible') pollNotifications();
  }, 15000);
}

// ---- Dashboard & Health ----
function loadHealth() {
  api('/health').then(function (d) { health = d; renderHealth(); })
    .catch(function (e) { document.getElementById('statCards').innerHTML = '<div class="stat"><b class="bad">error</b><span>' + esc(e) + '</span></div>'; });
}

function renderHealth() {
  if (!health) return;
  function pill(v) { return v ? '<span class="ok">● Ada</span>' : '<span class="bad">● Belum</span>'; }
  var h = health;
  var pending = jobs.filter(function (j) { return j.status === 'pending_approval'; });
  var failed = jobs.filter(function (j) { return j.status === 'failed'; });
  document.getElementById('statCards').innerHTML =
    '<div class="stat"><b>' + (h.nas_mounted ? '<span class="ok">● OK</span>' : '<span class="bad">● Mati</span>') + '</b><span>NAS ter-mount</span></div>' +
    '<div class="stat"><b>' + videos.length + '</b><span>Video di NAS</span></div>' +
    '<div class="stat"><b>' + jobs.filter(function (j) { return j.status === 'queued'; }).length + '</b><span>Job antre</span></div>' +
    '<div class="stat"><b>' + pending.length + '</b><span>Menunggu review</span></div>' +
    '<div class="stat"><b>' + jobs.filter(function (j) { return j.status === 'posted'; }).length + '</b><span>Terposting</span></div>';

  document.getElementById('failAlert').innerHTML = failed.length
    ? '<div class="alert-red"><b style="color:#991b1b">⚠️ ' + failed.length + ' job posting GAGAL</b><div style="font-size:13px;margin-top:4px">' +
      failed.slice(0, 3).map(function (j) { return esc(j.title || j.file || j.id) + ' (' + esc(j.target) + ')'; }).join('<br>') +
      (failed.length > 3 ? '<br>…dan ' + (failed.length - 3) + ' lagi' : '') +
      '</div><button class="danger" style="margin-top:8px" onclick="openQueueFiltered(\'failed\')">Lihat Job Gagal</button></div>'
    : '';

  document.getElementById('approvalAlert').innerHTML = pending.length
    ? '<div class="alert-amber"><b style="color:#9a3412">📝 ' + pending.length + ' job menunggu persetujuan owner</b><div style="font-size:13px;margin-top:4px">' +
      pending.slice(0, 3).map(function (j) { return esc(j.title || j.file || j.id) + ' (' + esc(j.target) + ', dari ' + esc(j.created_by) + ')'; }).join('<br>') +
      '</div><button class="ghost" style="margin-top:8px" onclick="openQueueFiltered(\'pending_approval\')">Review Sekarang</button></div>'
    : '';

  document.getElementById('statusList').innerHTML =
    '<div class="tbl-wrap"><table><tr><th>Layanan</th><th>Status</th></tr>' +
    '<tr><td>OmniRoute (otak AI)</td><td>' + pill(h.omniroute_key) + (h.ai_model ? ' <span class="muted">(' + esc(h.ai_model) + ')</span>' : '') + '</td></tr>' +
    '<tr><td>NAS (/mnt/nas)</td><td>' + pill(h.nas_mounted) + '</td></tr>' +
    '<tr><td>Facebook — MoodByte Page</td><td>' + pill(h.fb_page && h.fb_page.indexOf('ada') > -1) + '</td></tr>' +
    '<tr><td>YouTube — Askhila Media</td><td>' + pill(h.yt_askhila === 'ada') + '</td></tr>' +
    '<tr><td>YouTube — MoodByte</td><td>' + pill(h.yt_moodbyte === 'ada') + '</td></tr>' +
    '<tr><td>Notifikasi Telegram</td><td>' + pill(h.telegram === 'ada') + '</td></tr>' +
    '<tr><td>Server</td><td class="muted">' + esc(h.time || '') + '</td></tr></table></div>';
}

function openQueueFiltered(st) {
  document.getElementById('q-status').value = st || '';
  showView('schedule', 'queue');
}

// ---- Videos & Video Metadata ----
function loadVideos() {
  api('/api/videos').then(function (d) {
    videos = d.videos || [];
    var folders = {};
    videos.forEach(function (v) { var f = v.path.split('/')[1] || ''; folders[f] = 1; });
    var sel = document.getElementById('vfolder');
    var cur = sel.value;
    sel.innerHTML = '<option value="">Semua folder</option>' + Object.keys(folders).sort().map(function (f) {
      return '<option value="' + esc(f) + '">' + esc(f) + '</option>';
    }).join('');
    sel.value = cur;
    document.getElementById('videoList2').innerHTML = videos.map(function (v) { return '<option value="' + esc(v.path) + '">'; }).join('');
    renderVideos();
    renderHealth();
  });
  api('/api/videos/usage').then(function (d) { videoUsage = d.usage || {}; renderVideos(); }).catch(function () {});
  api('/api/videos/meta').then(function (d) { videoMeta = d.meta || {}; renderVideos(); }).catch(function () {});
}

function renderVideos() {
  var q = (document.getElementById('vsearch').value || '').toLowerCase();
  var f = document.getElementById('vfolder').value;
  var stf = document.getElementById('vstatus').value;
  var list = videos.filter(function (v) {
    if (f && v.path.split('/')[1] !== f) return false;
    if (q && v.path.toLowerCase().indexOf(q) < 0) return false;
    var mStatus = (videoMeta[v.path] && videoMeta[v.path].status) || 'raw';
    if (stf && mStatus !== stf) return false;
    return true;
  });
  if (!list.length) { document.getElementById('videoList').innerHTML = '<p class="muted">Tidak ada video yang cocok.</p>'; return; }
  document.getElementById('videoList').innerHTML =
    '<div class="tbl-wrap"><table><tr><th>File &amp; Catatan</th><th>Ukuran</th><th>Status</th><th>Posting</th><th></th></tr>' +
    list.map(function (v) {
      var u = videoUsage[v.path];
      var m = videoMeta[v.path];
      var posted = u && u.posted_count > 0;
      var postBadge = posted
        ? '<span class="badge b-posted">✓ Posted' + (u.posted_count > 1 ? ' ' + u.posted_count + 'x' : '') + '</span>'
        : (u && u.count > 0 ? '<span class="badge b-queued">⏳ Antre</span>' : '<span class="muted">—</span>');
      var metaBadge = m && m.status && m.status !== 'raw' ? badge(m.status) : '<span class="muted">—</span>';
      var noteHtml = m && m.note ? '<div class="muted" style="margin-top:2px">📝 ' + esc(m.note) + '</div>' : '';
      return '<tr' + (posted ? ' style="background:#f0fdf4"' : '') + '><td>' + esc(v.path) + noteHtml + '</td><td>' + fmtSize(v.size) +
        '</td><td>' + metaBadge + '</td><td>' + postBadge + '</td><td class="row">' +
        '<button class="ghost" data-act="previewVideo" data-path="' + esc(v.path) + '">▶</button>' +
        '<button class="ghost" data-act="editVideoMeta" data-path="' + esc(v.path) + '">🏷️</button>' +
        '<button class="ghost" data-act="aiPrepVideo" data-path="' + esc(v.path) + '">✨ AI</button>' +
        '<button class="ghost" data-act="useVideo" data-path="' + esc(v.path) + '">Pakai</button></td></tr>';
    }).join('') + '</table></div><p class="muted">' + list.length + ' file</p>';
}

function editVideoMeta(p) {
  var cur = videoMeta[p] || { status: 'ready', note: '' };
  var st = prompt('Status video (ready / revision / archive / raw):', cur.status || 'ready');
  if (st === null) return;
  st = st.trim().toLowerCase();
  if (['ready', 'revision', 'archive', 'raw'].indexOf(st) < 0) { alert('Status harus salah satu: ready, revision, archive, raw'); return; }
  var note = prompt('Catatan singkat video (opsional):', cur.note || '');
  if (note === null) return;
  api('/api/videos/meta', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: p, status: st, note: note }),
  }).then(function (d) {
    if (d.meta) { videoMeta[p] = d.meta; renderVideos(); }
    else alert(d.error || 'gagal simpan');
  });
}

function fmtDur(s) {
  if (!isFinite(s)) return '—';
  s = Math.round(s);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function showPreview(p, vid, mid, cid) {
  if (!p || !p.startsWith('videos/')) { if (cid) document.getElementById(cid).classList.add('hidden'); return; }
  var v = document.getElementById(vid), m = document.getElementById(mid);
  document.getElementById(cid).classList.remove('hidden');
  var known = videos.find(function (x) { return x.path === p; });
  var tried = 0;
  m.textContent = 'memuat metadata…';
  v.onerror = function () {
    if (tried < 1) {
      tried++;
      m.textContent = 'koneksi lambat, mencoba lagi…';
      setTimeout(function () { v.src = '/api/stream?path=' + encodeURIComponent(p) + '&t=' + Date.now(); v.load(); }, 1200);
      return;
    }
    m.textContent = 'Gagal memuat video — cek path / file di NAS, atau coba lagi.';
  };
  v.onloadedmetadata = function () {
    m.textContent = v.videoWidth + '×' + v.videoHeight + ' · ' + fmtDur(v.duration) + ' · ' + (known ? fmtSize(known.size) : '');
  };
  v.src = '/api/stream?path=' + encodeURIComponent(p);
  v.load();
}

function showFormPreview(p) { showPreview(p, 'previewVideo', 'previewMeta', 'previewCard'); }
function previewFromList(p) {
  showPreview(p, 'listPreviewVideo', 'listPreviewMeta', 'listPreview');
  document.getElementById('listPreview').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function closeListPreview() {
  var v = document.getElementById('listPreviewVideo');
  v.pause(); v.removeAttribute('src'); v.load();
  document.getElementById('listPreview').classList.add('hidden');
}
function useVideo(p) {
  document.getElementById('f-file').value = p;
  var base = p.split('/').pop().replace(/\.mp4$/i, '').replace(/-/g, ' ');
  document.getElementById('f-title').value = base;
  showView('content', 'create');
  showPreview(p, 'previewVideo', 'previewMeta', 'previewCard');
}

// ---- Thumbnails ----
function loadThumbnails() {
  api('/api/thumbnails').then(function (d) {
    thumbnails = d.thumbnails || [];
    var dl = document.getElementById('thumbList');
    if (dl) {
      dl.innerHTML = thumbnails.map(function (t) {
        return '<option value="' + esc(t.path) + '">' + esc(t.name) + ' (' + fmtSize(t.size) + ')</option>';
      }).join('');
    }
  }).catch(function () {});
}

function uploadThumbnailFile(input, selectId, msgId) {
  var file = input.files && input.files[0];
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) { document.getElementById(msgId).textContent = 'Maksimal 2 MB'; return; }
  document.getElementById(msgId).textContent = 'mengupload thumbnail…';
  var reader = new FileReader();
  reader.onload = function () {
    api('/api/thumbnails/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: file.name, data: reader.result }),
    }).then(function (d) {
      if (d.thumbnail) {
        document.getElementById(msgId).textContent = 'Thumbnail terupload: ' + d.thumbnail.name;
        loadThumbnails();
        setTimeout(function () {
          var el = document.getElementById(selectId);
          if (el) el.value = d.thumbnail.path;
          var prevId = selectId === 'ej-thumb' ? 'ej-thumb-preview' : 'f-thumb-preview';
          updateThumbPreview(selectId, prevId);
        }, 200);
      } else {
        document.getElementById(msgId).textContent = d.error || 'gagal upload';
      }
      input.value = '';
    }).catch(function (e) { document.getElementById(msgId).textContent = 'Gagal: ' + (e.message || e); });
  };
  reader.readAsDataURL(file);
}

// ---- Create Job, Multi-target & Smart Schedule Presets ----
function getSelectedTargets() {
  var out = [];
  document.querySelectorAll('.f-target-chk:checked').forEach(function (c) { out.push(c.value); });
  return out;
}

function setSelectedTargets(arr) {
  document.querySelectorAll('.f-target-chk').forEach(function (c) { c.checked = arr.indexOf(c.value) >= 0; });
  onTargetChange();
}

function selectMoodBytePair() {
  setSelectedTargets(['fb-moodbyte', 'yt-moodbyte']);
}

function onTargetChange() {
  var ts = getSelectedTargets();
  var destMap = {};
  destinationsCache.forEach(function (d) { destMap[d.id] = d; });
  var hasBlogger = ts.some(function (t) { return destMap[t] ? destMap[t].platform === 'blogger' : t.indexOf('blogger-') === 0; });
  var hasYT = !hasBlogger && ts.some(function (t) { return destMap[t] ? destMap[t].platform === 'youtube' : t.indexOf('yt-') === 0; });
  var hasFB = !hasBlogger && ts.some(function (t) { return destMap[t] ? destMap[t].platform === 'facebook' : t.indexOf('fb-') === 0; });
  document.getElementById('ytFields').classList.toggle('hidden', !hasYT);
  document.getElementById('fbNote').classList.toggle('hidden', !hasFB);
  var bf = document.getElementById('bloggerFields'); if (bf) bf.classList.toggle('hidden', !hasBlogger);
  var vw = document.getElementById('videoFileWrap'); if (vw) vw.classList.toggle('hidden', hasBlogger);
  var cw = document.getElementById('videoCaptionWrap'); if (cw) cw.classList.toggle('hidden', hasBlogger);
  var btnQ = document.getElementById('btnCreateQueued'); if (btnQ) btnQ.classList.toggle('hidden', hasBlogger);
  var primaryTarget = ts[0] || (destinationsCache[0] && destinationsCache[0].id) || 'fb-moodbyte';
  var rules = knowledgeCache && knowledgeCache.destination_rules;
  var r = destMap[primaryTarget] || (rules && rules[primaryTarget]);
  if (hasYT) {
    var ytTarget = ts.find(function (t) { return destMap[t] ? destMap[t].platform === 'youtube' : t.indexOf('yt-') === 0; }) || 'yt-moodbyte';
    var yr = destMap[ytTarget] || (rules && rules[ytTarget]);
    document.getElementById('f-short').checked = yr ? !!yr.is_short_default : (ytTarget === 'yt-moodbyte');
    document.getElementById('f-privacy').value = (yr && yr.privacy_default) || 'public';
  }
  var hint = document.getElementById('destRuleHint');
  if (hint) {
    var daysNote = (r && Array.isArray(r.schedule_days_wib) && r.schedule_days_wib.length)
      ? (' (' + r.schedule_days_wib.map(function (n) { return ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'][n] || n; }).join('/') + ')')
      : '';
    hint.textContent = r
      ? ('Rule ' + primaryTarget + ': ' + (r.language === 'id' ? 'Indonesia' : 'English') + ' · ' + r.format + ' · slot ' + (r.slots_wib || []).join(', ') + ' WIB' + daysNote)
      : '';
  }
  loadSlotPicker(primaryTarget);
  schedulePrecheckDebounced();
}

function sanitizePreviewHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

function toggleArticlePreview(textareaId, previewId) {
  var ta = document.getElementById(textareaId);
  var box = document.getElementById(previewId);
  if (!ta || !box) return;
  if (!box.classList.contains('hidden')) {
    box.classList.add('hidden');
    return;
  }
  box.innerHTML = '<div class="muted" style="margin-bottom:6px;font-size:12px">👁️ Preview Artikel (HTML)</div><div>' + (sanitizePreviewHtml(ta.value) || '<p class="muted">(konten kosong)</p>') + '</div>';
  box.classList.remove('hidden');
}

function importArticleFile(input, contentId, titleId, msgId) {
  var file = input.files && input.files[0];
  if (!file) return;
  var msg = document.getElementById(msgId);
  if (msg) msg.textContent = 'membaca file ' + file.name + '…';
  var reader = new FileReader();
  reader.onload = function () {
    var raw = String(reader.result || '');
    var isMd = /\.(md|markdown|txt)$/i.test(file.name);
    if (isMd) {
      var h1 = raw.match(/^#\s+(.+)$/m);
      var tEl = document.getElementById(titleId);
      if (h1 && tEl && !tEl.value.trim()) tEl.value = h1[1].trim();
      api('/api/blogger/md-to-html', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: raw }),
      }).then(function (d) {
        if (d.html != null) {
          document.getElementById(contentId).value = d.html;
          if (msg) msg.textContent = '✓ ' + file.name + ' dikonversi ke HTML.';
        } else if (msg) {
          msg.textContent = d.error || 'gagal konversi Markdown';
        }
      });
    } else {
      document.getElementById(contentId).value = raw;
      if (msg) msg.textContent = '✓ ' + file.name + ' dimuat sebagai HTML.';
    }
    input.value = '';
  };
  reader.readAsText(file);
}

function loadSlotPicker(target) {
  var box = document.getElementById('slotPickerBox');
  if (!box || !target) return;
  box.innerHTML = '<span class="muted">memuat slot ' + esc(target) + '…</span>';
  api('/api/schedule/next-slots?target=' + encodeURIComponent(target) + '&count=8').then(function (d) {
    var slots = d.slots || [];
    if (!slots.length) { box.innerHTML = '<span class="muted">Belum ada slot cadence.</span>'; return; }
    box.innerHTML = slots.map(function (s) {
      if (s.occupied) {
        return '<span class="badge b-failed" title="Terisi: ' + esc(s.job && s.job.title || '') + '">✕ ' + esc(s.wib_date.slice(5)) + ' ' + esc(s.wib_time) + '</span>';
      }
      return '<button type="button" class="ghost" onclick="pickSlotIso(\'' + esc(s.iso) + '\')">✓ ' + esc(s.wib_date.slice(5)) + ' ' + esc(s.wib_time) + ' WIB</button>';
    }).join('');
  }).catch(function () { box.innerHTML = ''; });
}

function pickSlotIso(iso) {
  var el = document.getElementById('f-sched');
  if (!el) return;
  el.value = fmtDatetimeLocal(new Date(iso));
  schedulePrecheckDebounced();
}

var precheckTimer = null;
function schedulePrecheckDebounced() {
  if (precheckTimer) clearTimeout(precheckTimer);
  precheckTimer = setTimeout(runSchedulePrecheck, 350);
}

function runSchedulePrecheck() {
  var box = document.getElementById('slotWarnBox');
  if (!box) return;
  var ts = getSelectedTargets();
  var file = (document.getElementById('f-file').value || '').trim();
  var title = (document.getElementById('f-title').value || '').trim();
  var sched = document.getElementById('f-sched').value;
  if (!ts.length || (!file && !title && !sched)) { box.innerHTML = ''; return; }
  api('/api/schedule/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targets: ts,
      file: file || undefined,
      title: title || undefined,
      scheduled_at: sched ? new Date(sched).toISOString() : undefined,
    }),
  }).then(function (d) {
    var html = '';
    if (d.conflicts && d.conflicts.length) {
      html += '<div class="alert-red"><b style="color:#991b1b">⛔ Bentrok Jadwal / Duplikat:</b>' +
        d.conflicts.map(function (c) {
          var sug = c.suggested_slot ? ' <button type="button" class="ghost" onclick="pickSlotIso(\'' + esc(c.suggested_slot.iso) + '\')">Pakai ' + esc(c.suggested_slot.label) + '</button>' : '';
          return '<div style="margin-top:4px">' + esc(c.message) + sug + '</div>';
        }).join('') + '</div>';
    }
    if (d.warnings && d.warnings.length) {
      html += '<div class="alert-amber"><b style="color:#9a3412">⚠️ Peringatan Tema/Judul Mirip (±2 hari):</b>' +
        d.warnings.map(function (w) { return '<div style="margin-top:4px">[' + esc(w.target) + '] ' + esc(w.message) + '</div>'; }).join('') + '</div>';
    }
    box.innerHTML = html;
  }).catch(function () {});
}

function fmtDatetimeLocal(d) {
  var w = new Date(d.getTime() + 7 * 3600 * 1000);
  return w.getUTCFullYear() + '-' + String(w.getUTCMonth() + 1).padStart(2, '0') + '-' + String(w.getUTCDate()).padStart(2, '0') +
    'T' + String(w.getUTCHours()).padStart(2, '0') + ':' + String(w.getUTCMinutes()).padStart(2, '0');
}

function setSchedPreset(inputId, preset) {
  var el = document.getElementById(inputId);
  if (!el) return;
  if (preset === 'clear') { el.value = ''; return; }
  var d = new Date();
  if (preset === 'plus2h') {
    d = new Date(d.getTime() + 2 * 3600 * 1000);
    d.setMinutes(0, 0, 0);
  } else if (preset === 'today19') {
    d.setHours(19, 0, 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  } else if (preset === 'tom12') {
    d.setDate(d.getDate() + 1);
    d.setHours(12, 0, 0, 0);
  } else if (preset === 'tom19') {
    d.setDate(d.getDate() + 1);
    d.setHours(19, 0, 0, 0);
  }
  el.value = fmtDatetimeLocal(d);
}

function getTemplateText(target) {
  var tpls = knowledgeCache && knowledgeCache.templates;
  var t = tpls && tpls[target];
  if (!t) return '';
  return [t.cta || '', t.hashtags || ''].filter(Boolean).join('\n');
}

function insertTemplateIntoForm() {
  var ts = getSelectedTargets();
  var target = ts[0] || 'fb-moodbyte';
  var txt = getTemplateText(target);
  if (!txt) { alert('Template belum diatur di Pengaturan.'); return; }
  var el = document.getElementById('f-caption');
  el.value = (el.value ? el.value.trimEnd() + '\n\n' : '') + txt;
}

function createJob(initialStatus) {
  var ts = getSelectedTargets();
  if (!ts.length) { document.getElementById('cmsg').textContent = 'pilih minimal 1 target'; return; }
  var hasBlogger = ts.some(function (t) { return isBloggerTargetClient(t); });
  var sched = document.getElementById('f-sched').value;
  var schedIso = sched ? new Date(sched + ':00+07:00').toISOString() : undefined;
  var body = hasBlogger ? {
    job_type: 'article',
    targets: ts,
    title: document.getElementById('f-title').value,
    content: document.getElementById('f-content').value,
    labels: (document.getElementById('f-labels').value || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean),
    is_draft: !!(document.getElementById('f-is-draft') && document.getElementById('f-is-draft').checked),
    dry_run: document.getElementById('f-dry').checked,
    scheduled_at: schedIso,
    initial_status: initialStatus === 'draft' ? 'draft' : 'pending_approval',
  } : {
    job_type: 'video',
    file: document.getElementById('f-file').value,
    targets: ts,
    title: document.getElementById('f-title').value,
    caption: document.getElementById('f-caption').value,
    tags: document.getElementById('f-tags').value.split(',').map(function (s) { return s.trim(); }).filter(Boolean),
    privacyStatus: document.getElementById('f-privacy').value,
    thumbnail: document.getElementById('f-thumb').value || undefined,
    dry_run: document.getElementById('f-dry').checked,
    isShort: document.getElementById('f-short').checked,
    scheduled_at: schedIso,
    initial_status: initialStatus || 'queued',
  };
  document.getElementById('cmsg').textContent = 'menyimpan…';
  api('/api/queue', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (d) {
    if (d.job) {
      var cnt = (d.jobs && d.jobs.length) || 1;
      document.getElementById('cmsg').textContent = cnt + ' job berhasil dibuat.';
      if (d.warnings && d.warnings.length) {
        alert('Job dibuat dengan peringatan tema/judul mirip:\n- ' + d.warnings.map(function (w) { return w.message; }).join('\n- '));
      }
      loadJobs();
      pollNotifications();
      showView('schedule', 'queue');
    } else {
      document.getElementById('cmsg').textContent = d.error || 'gagal';
    }
  }).catch(function (e) { document.getElementById('cmsg').textContent = 'Gagal: ' + (e.message || e); });
}

// ---- Queue, Filter, Edit Job, Approval & Async Posting ----
function loadJobs() {
  api('/api/queue').then(function (d) {
    jobs = d.jobs || [];
    renderJobs();
    var recent = jobs.slice(0, 5);
    document.getElementById('recentJobs').innerHTML = recent.length
      ? recent.map(function (j) {
          return '<div style="padding:6px 0;border-bottom:1px solid #f3f4f6">' + badge(j.status) + ' <b>' + esc(j.target) + '</b> — ' + esc(j.title || j.file || '') + '</div>';
        }).join('')
      : '<p class="muted">Belum ada job.</p>';
    renderHealth();
  }).catch(function (e) {
    document.getElementById('jobList').innerHTML = '<div class="note">Gagal memuat antrean: ' + esc(e && e.message || e) + '</div>';
  });
}

function renderJobs() {
  var q = (document.getElementById('q-search').value || '').toLowerCase();
  var tf = document.getElementById('q-target').value;
  var sf = document.getElementById('q-status').value;
  var list = jobs.filter(function (j) {
    if (tf && j.target !== tf) return false;
    if (sf && j.status !== sf) return false;
    if (q) {
      var hay = ((j.id || '') + ' ' + (j.title || '') + ' ' + (j.file || '')).toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  });
  document.getElementById('jobCount').textContent = list.length + '/' + jobs.length + ' job';
  if (!list.length) {
    document.getElementById('jobList').innerHTML = '<p class="muted">Tidak ada job yang cocok.</p>';
    return;
  }
  document.getElementById('jobList').innerHTML =
    '<div class="tbl-wrap"><table><tr><th>Job</th><th>Target</th><th>Status</th><th>Hasil / Catatan</th><th>Aksi</th></tr>' +
    list.map(function (j) {
      var res = '';
      if (j.status === 'scheduled_on_platform') {
        res = '<div style="font-size:12px;color:#5b21b6;font-weight:600">⏳ Sudah ter-upload &amp; terjadwal di platform</div>' +
          (j.publish_at ? '<div class="muted" style="font-size:12px">Tayang otomatis: <b>' + esc(fmtWib(j.publish_at_wib || j.publish_at)) + '</b></div>' : '') +
          (j.platform_post_id || (j.result && j.result.post_id) ? '<div class="muted" style="font-size:11px">ID Platform: <code>' + esc(j.platform_post_id || j.result.post_id) + '</code>' + (j.result && j.result.url ? ' · <a href="' + esc(j.result.url) + '" target="_blank" rel="noopener">Buka ↗</a>' : '') + '</div>' : '') +
          (j.platform_synced_at ? '<div class="ok" style="font-size:11px">✓ Tersinkron ' + esc(fmtWib(j.platform_synced_at)) + '</div>' : '');
      } else if (j.status === 'uploading') {
        res = '<span class="muted">⬆️ Sedang pre-upload ke platform…</span>';
      } else if (j.status === 'cancelled') {
        res = '<span class="muted">🚫 Dibatalkan oleh ' + esc(j.cancelled_by || '-') + (j.cancel_reason ? (' (' + esc(j.cancel_reason) + ')') : '') + '</span>';
      } else if (j.result && j.result.url) res = '<a href="' + esc(j.result.url) + '" target="_blank" rel="noopener">Lihat postingan ↗</a>';
      else if (j.result && j.result.error) res = '<span class="bad">' + esc(j.result.error) + '</span>';
      else if (j.result && j.result.note) res = '<span class="muted">' + esc(j.result.note) + '</span>';
      if (j.preupload_fallback_jit) res += '<div class="bad" style="font-size:12px">⚠️ Fallback just-in-time (pre-upload gagal: ' + esc(j.preupload_error || '-') + ')</div>';
      else if (j.preupload_deferred_reason) res += '<div class="muted" style="font-size:12px">⏸️ Pre-upload ditunda: ' + esc(j.preupload_deferred_reason) + '</div>';
      if (j.result && j.result.thumbnail_uploaded) res += '<div class="ok" style="font-size:12px">🖼️ Thumbnail terpasang</div>';
      else if (j.result && j.result.thumbnail_error) res += '<div class="bad" style="font-size:12px">⚠️ Thumb gagal: ' + esc(j.result.thumbnail_error) + '</div>';
      if (j.verification) {
        res += j.verification.ok
          ? '<div class="ok" style="font-size:12px">✓ Verifikasi pasca-posting OK</div>'
          : '<div class="bad" style="font-size:12px">🚨 Verifikasi menyimpang: ' + esc((j.verification.issues || []).join('; ')) + '</div>';
      }
      if (j.review_note) res += '<div class="bad" style="font-size:12px">Revisi: ' + esc(j.review_note) + '</div>';
      if (j.unapproved_by) res += '<div class="muted" style="font-size:12px">↩ Di-unapprove oleh ' + esc(j.unapproved_by) + (j.unapprove_note ? ' (' + esc(j.unapprove_note) + ')' : '') + '</div>';
      if (j.file_source === 'drive') res += '<div class="muted" style="font-size:12px">☁️ Sumber: Google Drive fallback</div>';
      if (j.retry_after) res += '<div class="muted" style="font-size:12px">Auto-retry #' + (j.retry_count || 1) + ' jam ' + esc(fmtWib(j.retry_after)) + '</div>';

      var act = '<div class="row">';
      var canApproveThis = canMeApproveJob(j);
      var isBloggerJob = j.job_type === 'article' || isBloggerTargetClient(j.target);
      if (j.status === 'pending_approval') {
        if (canApproveThis) {
          act += '<button class="success" data-act="approveJob" data-id="' + esc(j.id) + '">✓ Setujui</button>';
          act += '<button class="ghost" data-act="reviseJob" data-id="' + esc(j.id) + '">Revisi</button>';
        } else {
          if (isFbTargetClient(j.target)) act += '<span class="muted" style="font-size:12px" title="Job Facebook hanya boleh disetujui Yogi/Jkowi">🔒 Approve FB: Yogi/Jkowi</span>';
          else if (isBloggerJob) act += '<span class="muted" style="font-size:12px" title="Job Blogger hanya boleh disetujui Yogi/Jkowi">🔒 Approve Blogger: Yogi/Jkowi</span>';
          if (canMeRequestRevision(j)) act += '<button class="ghost" data-act="reviseJob" data-id="' + esc(j.id) + '">📝 Catatan QC / Revisi</button>';
        }
      }
      if (j.status === 'draft') {
        act += '<button class="ghost" data-act="submitReviewJob" data-id="' + esc(j.id) + '">Ajukan Review</button>';
        if (!isBloggerJob || canApproveThis) act += '<button class="ghost" data-act="retryJob" data-id="' + esc(j.id) + '">Antrekan</button>';
      }
      if (j.status === 'queued') {
        act += '<button class="ghost" data-act="postJob" data-id="' + esc(j.id) + '">Posting</button>';
        if (canMeUnapprove()) act += '<button class="ghost" data-act="unapproveJob" data-id="' + esc(j.id) + '">↩ Unapprove</button>';
      }
      if (j.status === 'dry_run_ok') act += '<button class="ghost" data-act="postJob" data-live="1" data-id="' + esc(j.id) + '">Posting Asli</button>';
      if (j.status === 'failed') act += '<button class="ghost" data-act="retryJob" data-id="' + esc(j.id) + '">Ulangi</button>';
      if (j.status === 'scheduled_on_platform') {
        act += '<button class="ghost" data-act="editJob" data-id="' + esc(j.id) + '">✏️ Edit &amp; Sinkron</button>';
        act += '<button class="danger" data-act="cancelJob" data-id="' + esc(j.id) + '">🚫 Batalkan di Platform</button>';
      }
      if (j.status !== 'posting' && j.status !== 'uploading' && j.status !== 'posted' && j.status !== 'cancelled' && !isBloggerJob) act += '<button class="ghost" data-act="aiReviewJob" data-id="' + esc(j.id) + '">🤖 Cek AI</button>';
      if (j.status !== 'posting' && j.status !== 'uploading' && j.status !== 'posted' && j.status !== 'scheduled_on_platform' && j.status !== 'cancelled') act += '<button class="ghost" data-act="editJob" data-id="' + esc(j.id) + '">Edit</button>';
      act += '<button class="ghost" data-act="duplicateJob" data-id="' + esc(j.id) + '">Duplikat</button>';
      if (j.status !== 'posting' && j.status !== 'uploading') act += '<button class="danger" data-act="deleteJob" data-id="' + esc(j.id) + '">Hapus</button>';
      act += '</div>';

      var subLine = isBloggerJob
        ? ('📝 Artikel Blogger' + (j.is_draft ? ' (Draf)' : '') + ((j.labels && j.labels.length) ? (' · ' + j.labels.join(', ')) : ''))
        : (j.file || '');
      return '<tr><td><b>' + esc(j.id) + '</b><br><span class="muted">' + esc(subLine) + '</span><br><span class="muted">' +
        esc(j.title || '') + (j.scheduled_at ? ' · ⏰ ' + esc(fmtWib(j.scheduled_at_wib || j.scheduled_at)) : '') +
        (j.thumbnail ? ' · 🖼️' : '') + '</span></td><td>' +
        esc(j.target) + '</td><td>' + badge(j.status) + '</td><td>' + res + '</td><td>' + act + '</td></tr>';
    }).join('') + '</table></div>';
}

function openEditJob(id) {
  var j = jobs.find(function (x) { return x.id === id; });
  if (!j) return;
  document.getElementById('ej-id').value = j.id;
  var ejT = document.getElementById('ej-target'); if (ejT) ejT.value = j.target || '';
  var ejF = document.getElementById('ej-file'); if (ejF) ejF.value = j.file || '';
  document.getElementById('ej-id-lbl').textContent = j.id + ' (' + j.target + ')';
  document.getElementById('ej-title').value = j.title || '';
  document.getElementById('ej-caption').value = j.caption || '';
  document.getElementById('ej-tags').value = (j.tags || []).join(', ');
  document.getElementById('ej-privacy').value = j.privacyStatus || 'public';
  document.getElementById('ej-short').checked = j.isShort !== false;
  document.getElementById('ej-thumb').value = j.thumbnail || '';
  document.getElementById('ej-sched').value = j.scheduled_at ? fmtDatetimeLocal(new Date(j.scheduled_at)) : '';
  document.getElementById('ej-dry').checked = !!j.dry_run;
  var isBlogger = j.job_type === 'article' || isBloggerTargetClient(j.target);
  var isFb = isFbTargetClient(j.target);
  document.getElementById('ej-yt-fields').classList.toggle('hidden', isFb || isBlogger);
  var ejVc = document.getElementById('ej-video-caption-wrap'); if (ejVc) ejVc.classList.toggle('hidden', isBlogger);
  var ejBf = document.getElementById('ej-blogger-fields'); if (ejBf) ejBf.classList.toggle('hidden', !isBlogger);
  if (isBlogger) {
    var ejContentEl = document.getElementById('ej-content');
    ejContentEl.value = j.content || '';
    document.getElementById('ej-labels').value = (j.labels || []).join(', ');
    document.getElementById('ej-is-draft').checked = !!j.is_draft;
    var ejAp = document.getElementById('ej-article-preview'); if (ejAp) ejAp.classList.add('hidden');
    if (j.content == null && j.has_content) {
      ejContentEl.value = 'Memuat konten artikel…';
      ejContentEl.disabled = true;
      api('/api/jobs/' + encodeURIComponent(j.id)).then(function (d) {
        if (document.getElementById('ej-id').value === j.id && d && d.job) {
          j.content = d.job.content || '';
          ejContentEl.value = j.content;
        }
      }).catch(function () {
        if (document.getElementById('ej-id').value === j.id) ejContentEl.value = '';
      }).finally(function () {
        ejContentEl.disabled = false;
      });
    }
  }
  var ejBrief = document.getElementById('ej-ai-brief'); if (ejBrief) ejBrief.value = '';
  var ejAiMsg = document.getElementById('ej-ai-msg'); if (ejAiMsg) ejAiMsg.textContent = '';
  var ejThMsg = document.getElementById('ej-thumb-msg'); if (ejThMsg) ejThMsg.textContent = '';
  var ejThHook = document.getElementById('ej-thumb-hook'); if (ejThHook) ejThHook.value = '';
  if (!isBlogger) updateThumbPreview('ej-thumb', 'ej-thumb-preview');
  document.getElementById('ej-msg').textContent = '';
  document.getElementById('editJobCard').classList.remove('hidden');
  document.getElementById('editJobCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function closeEditJob() {
  document.getElementById('editJobCard').classList.add('hidden');
}

function saveEditJob() {
  var id = document.getElementById('ej-id').value;
  var target = document.getElementById('ej-target') ? document.getElementById('ej-target').value : '';
  var isBlogger = isBloggerTargetClient(target);
  var sched = document.getElementById('ej-sched').value;
  var schedIso = sched ? new Date(sched + ':00+07:00').toISOString() : '';
  var body = isBlogger ? {
    title: document.getElementById('ej-title').value,
    content: document.getElementById('ej-content').value,
    labels: (document.getElementById('ej-labels').value || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean),
    is_draft: document.getElementById('ej-is-draft').checked,
    scheduled_at: schedIso,
    dry_run: document.getElementById('ej-dry').checked,
  } : {
    title: document.getElementById('ej-title').value,
    caption: document.getElementById('ej-caption').value,
    tags: document.getElementById('ej-tags').value.split(',').map(function (s) { return s.trim(); }).filter(Boolean),
    privacyStatus: document.getElementById('ej-privacy').value,
    isShort: document.getElementById('ej-short').checked,
    thumbnail: document.getElementById('ej-thumb').value || '',
    scheduled_at: schedIso,
    dry_run: document.getElementById('ej-dry').checked,
  };
  document.getElementById('ej-msg').textContent = 'menyimpan…';
  api('/api/jobs/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(function (d) {
    if (d.job) { closeEditJob(); loadJobs(); }
    else document.getElementById('ej-msg').textContent = d.error || 'gagal';
  }).catch(function (e) { document.getElementById('ej-msg').textContent = 'Gagal: ' + (e.message || e); });
}

function approveJob(id) {
  api('/api/jobs/' + encodeURIComponent(id) + '/approve', { method: 'POST' }).then(function (d) {
    if (d.error) alert('Gagal: ' + d.error);
    loadJobs(); pollNotifications();
  });
}

function unapproveJob(id) {
  var note = prompt('Alasan mengembalikan job ini ke Pending Approval (opsional):', '');
  if (note === null) return;
  api('/api/jobs/' + encodeURIComponent(id) + '/unapprove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: note }),
  }).then(function (d) {
    if (d.error) alert('Gagal: ' + d.error);
    loadJobs(); pollNotifications();
  });
}

function reviseJob(id) {
  var note = prompt('Catatan revisi untuk pembuat job:', '');
  if (note === null) return;
  api('/api/jobs/' + encodeURIComponent(id) + '/request-revision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: note }),
  }).then(function (d) {
    if (d.error) alert('Gagal: ' + d.error);
    loadJobs(); pollNotifications();
  });
}

function submitReviewJob(id) {
  api('/api/jobs/' + encodeURIComponent(id) + '/submit-review', { method: 'POST' }).then(function (d) {
    if (d.error) alert('Gagal: ' + d.error);
    loadJobs(); pollNotifications();
  });
}

function pollJobDone(id) {
  setTimeout(function () {
    api('/api/jobs/' + encodeURIComponent(id)).then(function (d) {
      loadJobs();
      if (!d.job) return;
      if (d.job.status === 'posting') pollJobDone(id);
      else if (d.job.result && d.job.result.url) alert('Terposting: ' + d.job.result.url);
      else if (d.job.result && d.job.result.error) alert('Gagal: ' + d.job.result.error);
      else if (d.job.result && d.job.result.note) alert(d.job.result.note);
    }).catch(function () {});
  }, 2000);
}

function postJob(id, forceLive) {
  var msg = forceLive ? 'Posting ASLI job ' + id + ' sekarang (keluar dari dry-run)?' : 'Posting job ' + id + ' sekarang?';
  if (!confirm(msg)) return;
  api('/api/jobs/' + encodeURIComponent(id) + '/post?async=1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(forceLive ? { live: true } : {}),
  }).then(function (d) {
    loadJobs();
    if (d.error) { alert('Gagal: ' + d.error); return; }
    if (d.started) { pollJobDone(id); return; }
    if (d.job && d.job.result && d.job.result.url) alert('Terposting: ' + d.job.result.url);
    else if (d.job && d.job.result && d.job.result.error) alert('Gagal: ' + d.job.result.error);
  }).catch(function (e) { alert('Gagal: ' + (e.message || e)); });
}

function cancelJob(id) {
  var reason = prompt('Batalkan job ' + id + ' (jika sudah ter-upload di platform, konten terjadwal di YouTube/Blogger akan ikut dihapus via API). Alasan (opsional):', '');
  if (reason === null) return;
  api('/api/jobs/' + encodeURIComponent(id) + '/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: reason }),
  }).then(function (d) {
    if (d.error) alert('Gagal membatalkan: ' + d.error);
    loadJobs(); pollNotifications();
  }).catch(function (e) { alert('Gagal: ' + (e.message || e)); });
}

function deleteJob(id) {
  if (!confirm('Hapus job ' + id + '?')) return;
  api('/api/jobs/' + encodeURIComponent(id), { method: 'DELETE' }).then(function (d) {
    if (d.error) alert('Gagal: ' + d.error);
    loadJobs(); pollNotifications();
  }).catch(function (e) { alert('Gagal: ' + (e.message || e)); });
}

function retryJob(id) {
  api('/api/jobs/' + encodeURIComponent(id) + '/retry', { method: 'POST' }).then(function (d) {
    if (d.error) alert('Gagal: ' + d.error);
    loadJobs(); pollNotifications();
  }).catch(function (e) { alert('Gagal: ' + (e.message || e)); });
}

function duplicateJob(id) {
  api('/api/jobs/' + encodeURIComponent(id) + '/duplicate', { method: 'POST' }).then(function (d) {
    if (d.job) { loadJobs(); pollNotifications(); }
    else alert(d.error || 'gagal menduplikat job');
  }).catch(function (e) { alert('Gagal: ' + (e.message || e)); });
}

// ---- AI, Knowledge, Templates & Telegram ----
function loadAiUsage() {
  api('/api/office/ai/usage').then(function (d) {
    var s = d.stats || {};
    var rows = Object.keys(s).map(function (a) {
      var x = s[a];
      return '<div>' + esc(a) + ': <b>' + x.today + '</b> hari ini / ' + x.total + ' total · error ' + x.errors +
        (x.last_error ? ' · terakhir: ' + esc(x.last_error.slice(0, 80)) : '') + '</div>';
    }).join('') || '<div class="muted">Belum ada pemakaian AI tercatat.</div>';
    var cb = d.circuit && d.circuit.tripped ? '<div class="note">⚠ AI cooldown aktif (gagal beruntun). Tunggu beberapa menit.</div>' : '';
    var html = '<div>Kuota harian per agen: <b>' + esc(d.quota) + '</b> request.</div>' + cb + rows;
    var el = document.getElementById('aiUsage'); if (el) el.innerHTML = html;
    var el2 = document.getElementById('aiUsageTable'); if (el2) el2.innerHTML = html;
  }).catch(function () {
    var el = document.getElementById('aiUsage'); if (el) el.textContent = 'Gagal memuat pemakaian AI.';
  });
}

function loadKnowledge() {
  api('/api/office/knowledge').then(function (d) {
    var k = d.knowledge || {};
    knowledgeCache = k;
    document.getElementById('k-brand').value = k.brand || '';
    document.getElementById('k-rules').value = (k.rules || []).join('\n');
    renderDestRuleForm();
  }).catch(function () {});
}

function renderDestRuleForm() {
  var sel = document.getElementById('dr-target');
  if (!sel) return;
  var t = sel.value || 'yt-moodbyte';
  var r = (knowledgeCache && knowledgeCache.destination_rules && knowledgeCache.destination_rules[t]) || {};
  document.getElementById('dr-lang').value = r.language || 'en';
  document.getElementById('dr-privacy').value = r.privacy_default || 'public';
  document.getElementById('dr-short').checked = !!r.is_short_default;
  document.getElementById('dr-audience').value = r.audience || '';
  document.getElementById('dr-format').value = r.format || '';
  document.getElementById('dr-slots').value = (r.slots_wib || []).join(', ');
  document.getElementById('dr-cadence').value = r.cadence_per_day || 1;
  document.getElementById('dr-title-rules').value = r.title_rules || '';
  document.getElementById('dr-cta').value = r.cta || '';
  document.getElementById('dr-hashtags').value = r.hashtags || '';
  document.getElementById('dr-tpl').value = r.caption_template || '';
  document.getElementById('dr-notes').value = r.notes || '';
}

function saveDestRule() {
  var t = document.getElementById('dr-target').value;
  var msg = document.getElementById('dr-msg');
  if (msg) msg.textContent = 'menyimpan…';
  var payload = {
    language: document.getElementById('dr-lang').value,
    privacy_default: document.getElementById('dr-privacy').value,
    is_short_default: document.getElementById('dr-short').checked,
    audience: document.getElementById('dr-audience').value,
    format: document.getElementById('dr-format').value,
    slots_wib: document.getElementById('dr-slots').value.split(/[,\s]+/).filter(Boolean),
    cadence_per_day: parseInt(document.getElementById('dr-cadence').value || '1', 10),
    title_rules: document.getElementById('dr-title-rules').value,
    cta: document.getElementById('dr-cta').value,
    hashtags: document.getElementById('dr-hashtags').value,
    caption_template: document.getElementById('dr-tpl').value,
    notes: document.getElementById('dr-notes').value,
  };
  api('/api/destinations/' + encodeURIComponent(t) + '/rules', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(function (d) {
    if (d.rule) {
      knowledgeCache.destination_rules = knowledgeCache.destination_rules || {};
      knowledgeCache.destination_rules[t] = d.rule;
      knowledgeCache.templates = knowledgeCache.templates || {};
      knowledgeCache.templates[t] = { cta: d.rule.cta, hashtags: d.rule.hashtags };
      if (msg) msg.textContent = 'Rule ' + t + ' tersimpan ✓';
    } else if (msg) {
      msg.textContent = 'Gagal: ' + (d.error || '');
    }
  }).catch(function (e) { if (msg) msg.textContent = 'Gagal: ' + (e.message || e); });
}

function saveKnowledge() {
  var rules = document.getElementById('k-rules').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
  api('/api/office/knowledge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ brand: document.getElementById('k-brand').value, rules: rules }),
  }).then(function (d) {
    if (d.knowledge) knowledgeCache = d.knowledge;
    document.getElementById('kmsg').textContent = d.knowledge ? 'Tersimpan.' : (d.error || 'gagal');
  }).catch(function (e) { document.getElementById('kmsg').textContent = 'Gagal: ' + (e.message || e); });
}

function aiPrepVideo(filePath) {
  var guess = /askhila|persib|koplo/i.test(filePath) ? 'yt-askhila' : 'yt-moodbyte';
  var target = prompt('Siapkan draft job otomatis oleh AI untuk target mana?\n(fb-moodbyte / yt-moodbyte / yt-askhila)', guess);
  if (!target) return;
  target = target.trim();
  if (['fb-moodbyte', 'yt-moodbyte', 'yt-askhila'].indexOf(target) < 0) {
    alert('Target harus salah satu: fb-moodbyte, yt-moodbyte, atau yt-askhila');
    return;
  }
  api('/api/ai/prep-job', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: filePath, target: target, initial_status: 'pending_approval' }),
  }).then(function (d) {
    if (d.job) {
      alert('AI selesai menyiapkan draft: "' + d.job.title + '" (status: pending_approval).');
      loadJobs();
      pollNotifications();
      showView('schedule', 'queue');
    } else {
      alert('Gagal AI Draft: ' + (d.error || 'error'));
    }
  }).catch(function (e) { alert('Gagal: ' + (e.message || e)); });
}

function aiReviewJob(id) {
  var card = document.getElementById('aiReviewCard');
  var out = document.getElementById('aiReviewOut');
  card.classList.remove('hidden');
  out.textContent = '🤖 Otak AI sedang mengevaluasi job ' + id + '…';
  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  api('/api/ai/review-job/' + encodeURIComponent(id), { method: 'POST' }).then(function (d) {
    if (d.review) {
      out.textContent = 'Job ' + id + (d.model ? ' (model: ' + d.model + ')' : '') + ':\n\n' + d.review;
    } else {
      out.textContent = 'Gagal cek AI: ' + (d.error || 'error');
    }
  }).catch(function (e) { out.textContent = 'Gagal: ' + (e.message || e); });
}

function runAiDailyBrief(postToUmum) {
  var card = document.getElementById('aiBriefCard');
  var out = document.getElementById('aiBriefOut');
  card.classList.remove('hidden');
  out.textContent = postToUmum ? '🤖 Menyiapkan & mengirim ringkasan ke #umum…' : '🤖 Otak AI sedang menganalisis kondisi KontenHub…';
  api('/api/ai/daily-brief', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(postToUmum ? { post_to_channel: 'umum' } : {}),
  }).then(function (d) {
    if (d.brief) {
      out.textContent = d.brief + (d.posted ? '\n\n✓ Sudah diposting ke channel #umum.' : '');
      if (d.posted) pollNotifications();
    } else {
      out.textContent = 'Gagal: ' + (d.error || 'error');
    }
  }).catch(function (e) { out.textContent = 'Gagal: ' + (e.message || e); });
}

function loadAiModelSettings(fetchCatalog) {
  var msg = document.getElementById('aiModelMsg');
  if (fetchCatalog && msg) msg.textContent = 'memuat katalog model dari OmniRoute…';
  api('/api/settings/ai' + (fetchCatalog ? '?models=1&refresh=1' : '')).then(function (d) {
    if (d.primary != null) document.getElementById('ai-model-primary').value = d.primary;
    if (d.fallback != null) document.getElementById('ai-model-fallback').value = d.fallback;
    if (d.models && d.models.length) {
      document.getElementById('omniModelList').innerHTML = d.models.map(function (m) {
        return '<option value="' + esc(m) + '">';
      }).join('');
      if (msg) msg.textContent = d.models.length + ' model dimuat dari OmniRoute.';
    } else if (fetchCatalog && msg) {
      msg.textContent = 'Katalog model kosong / tidak terjangkau.';
    }
  }).catch(function () {});
}

function saveAiModelSettings() {
  var msg = document.getElementById('aiModelMsg');
  if (msg) msg.textContent = 'menyimpan…';
  api('/api/settings/ai', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      primary: document.getElementById('ai-model-primary').value,
      fallback: document.getElementById('ai-model-fallback').value,
    }),
  }).then(function (d) {
    if (d.error) { if (msg) msg.textContent = d.error; }
    else { if (msg) msg.textContent = 'Tersimpan ✓ (' + d.primary + ')'; loadHealth(); }
  }).catch(function (e) { if (msg) msg.textContent = 'Gagal: ' + (e.message || e); });
}

// ---- Dynamic Destinations & Agents Registry + Detail Recap Views ----
function syncDynamicDropdowns() {
  var activeDests = destinationsCache.filter(function (d) { return d.active !== false; });
  var tBox = document.getElementById('f-targets-box');
  if (tBox && activeDests.length) {
    var prevChecked = getSelectedTargets();
    if (!prevChecked.length) prevChecked = [activeDests[0].id];
    var html = activeDests.map(function (d) {
      var chk = prevChecked.indexOf(d.id) >= 0 ? ' checked' : '';
      return '<label class="check-pill"><input type="checkbox" class="f-target-chk" value="' + esc(d.id) + '"' + chk + ' onchange="onTargetChange()"> ' + esc(d.name) + '</label>';
    }).join('');
    if (activeDests.some(function (d) { return d.id === 'fb-moodbyte'; }) && activeDests.some(function (d) { return d.id === 'yt-moodbyte'; })) {
      html += '<button type="button" class="ghost" onclick="selectMoodBytePair()">⚡ MoodByte FB+YT</button>';
    }
    tBox.innerHTML = html;
  }
  ['q-target', 'a-target', 'dr-target', 'cb-target', 'cb-new-target', 't-ai-target', 'yto-target'].forEach(function (id) {
    var sel = document.getElementById(id);
    if (!sel || !destinationsCache.length) return;
    var cur = sel.value;
    var list = (id === 'yto-target')
      ? activeDests.filter(function (d) { return d.platform === 'youtube'; })
      : ((id === 'a-target' || id === 'cb-new-target' || id === 't-ai-target') ? activeDests : destinationsCache);
    if (id === 'yto-target' && !list.length) list = activeDests;
    var prefix = (id === 'q-target' || id === 'cb-target') ? '<option value="">Semua target</option>' : '';
    sel.innerHTML = prefix + list.map(function (d) {
      return '<option value="' + esc(d.id) + '">' + esc(d.name) + ' (' + esc(d.id) + ')</option>';
    }).join('');
    if (cur) sel.value = cur;
    if (!sel.value && sel.options.length) sel.selectedIndex = 0;
  });

  var activeAgents = agentsCache.filter(function (a) { return !a.disabled; });
  ['o-to', 't-to', 'nd-owner', 'yto-assignee'].forEach(function (id) {
    var sel = document.getElementById(id);
    if (!sel || !activeAgents.length) return;
    var cur = sel.value;
    sel.innerHTML = activeAgents.map(function (a) {
      return '<option value="' + esc(a.username) + '">' + esc(a.username) + ' (' + esc(a.display_name || a.role) + ')</option>';
    }).join('');
    if (cur) sel.value = cur;
    if (id === 'yto-assignee' && !cur) onYtOutlierTargetChange();
  });
  var mb = document.getElementById('chatMentionBar');
  if (mb) {
    var chips = activeAgents.map(function (a) {
      return '<button type="button" class="chat-chip" onclick="insertMention(\'' + esc(a.username) + '\')">@' + esc(a.username) + '</button>';
    }).join('');
    mb.innerHTML = chips + '<button type="button" class="chat-chip" onclick="insertMention(\'ai\')">🤖 @ai</button>';
  }
}

function loadDestinations() {
  api('/api/destinations?all=1').then(function (d) {
    destinationsCache = d.destinations || [];
    syncDynamicDropdowns();
    var addBtn = document.getElementById('btnShowAddDest');
    if (addBtn) addBtn.classList.toggle('hidden', !isAdminMe());
    var grid = document.getElementById('destCardsGrid');
    if (!grid) return;
    if (!destinationsCache.length) { grid.innerHTML = '<p class="muted">Belum ada channel / page.</p>'; return; }
    grid.innerHTML = destinationsCache.map(function (c) {
      var st = c.stats || {};
      var platIco = c.platform === 'facebook' ? '📘 FB Page' : (c.platform === 'blogger' ? '📝 Blogger' : '▶️ YouTube');
      var tokBadge = c.has_token ? '<span class="ok" style="font-size:12px">● Token OK</span>' : '<span class="bad" style="font-size:12px">● Token Belum</span>';
      var slotTxt = c.next_free_slot ? ('Slot berikut: ' + c.next_free_slot.label) : '—';
      return '<div class="entity-card' + (c.active === false ? ' inactive' : '') + '" data-act="openDestDetail" data-dest="' + esc(c.id) + '">' +
        '<div class="entity-title"><span>' + esc(c.name) + '</span><span class="badge">' + platIco + '</span></div>' +
        '<div class="row" style="justify-content:space-between;font-size:12px"><span class="muted"><code>' + esc(c.id) + '</code> · PIC: <b>' + esc(c.owner_agent || '-') + '</b></span>' + tokBadge + '</div>' +
        '<div class="muted" style="font-size:12px">' + esc(c.description || c.notes || 'Klik untuk lihat rekap & aturan channel.') + '</div>' +
        '<div class="entity-kpis">' +
        '<div class="entity-kpi"><b>' + (st.published_count || 0) + '</b><span>Publish</span></div>' +
        '<div class="entity-kpi"><b>' + (st.total_views || 0) + '</b><span>Views</span></div>' +
        '<div class="entity-kpi"><b>' + ((st.queued_count || 0) + (st.pending_approval_count || 0)) + '</b><span>Antre</span></div>' +
        '</div>' +
        '<div class="muted" style="font-size:11px">⏰ ' + esc(slotTxt) + (c.active === false ? ' · <b class="bad">ARSIP</b>' : '') + '</div>' +
        '</div>';
    }).join('');
    if (currentDetailDestId && !document.getElementById('destDetailView').classList.contains('hidden')) {
      openDestDetail(currentDetailDestId);
    }
  }).catch(function () {});
}

function toggleAddDestForm(force) {
  var el = document.getElementById('addDestCard');
  if (!el) return;
  if (typeof force === 'boolean') el.classList.toggle('hidden', !force);
  else el.classList.toggle('hidden');
  onNewDestPlatformChange();
}

function onNewDestPlatformChange() {
  var plat = document.getElementById('nd-platform').value;
  document.getElementById('nd-fb-fields').classList.toggle('hidden', plat !== 'facebook');
  document.getElementById('nd-yt-note').classList.toggle('hidden', plat !== 'youtube');
}

function submitNewDestination() {
  var plat = document.getElementById('nd-platform').value;
  var msg = document.getElementById('nd-msg');
  msg.textContent = 'menyimpan…';
  api('/api/destinations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      platform: plat,
      slug: document.getElementById('nd-slug').value,
      name: document.getElementById('nd-name').value,
      owner_agent: document.getElementById('nd-owner').value,
      description: document.getElementById('nd-desc').value,
      page_id: plat === 'facebook' ? document.getElementById('nd-page-id').value : undefined,
      token: plat === 'facebook' ? document.getElementById('nd-token').value : undefined,
      language: document.getElementById('nd-lang').value,
      slots_wib: document.getElementById('nd-slots').value.split(/[,\s]+/).filter(Boolean),
      is_short_default: document.getElementById('nd-short').checked,
      cta: document.getElementById('nd-cta').value,
      hashtags: document.getElementById('nd-tags').value,
    }),
  }).then(function (d) {
    if (d.destination) {
      msg.textContent = '';
      document.getElementById('nd-slug').value = '';
      document.getElementById('nd-name').value = '';
      document.getElementById('nd-desc').value = '';
      document.getElementById('nd-page-id').value = '';
      document.getElementById('nd-token').value = '';
      toggleAddDestForm(false);
      loadDestinations();
      loadKnowledge();
      openDestDetail(d.destination.id);
    } else {
      msg.textContent = 'Gagal: ' + (d.error || '');
    }
  }).catch(function (e) { msg.textContent = 'Gagal: ' + (e.message || e); });
}

function closeDestDetail() {
  currentDetailDestId = null;
  document.getElementById('destDetailView').classList.add('hidden');
  document.getElementById('destGridView').classList.remove('hidden');
  loadDestinations();
}

function createJobForDest(destId) {
  showView('content', 'create');
  setTimeout(function () { setSelectedTargets([destId]); }, 80);
}

function openDestDetail(destId) {
  currentDetailDestId = destId;
  document.getElementById('destGridView').classList.add('hidden');
  var box = document.getElementById('destDetailView');
  box.classList.remove('hidden');
  box.innerHTML = '<div class="card"><p class="muted">memuat rekap detail ' + esc(destId) + '…</p></div>';
  api('/api/destinations/' + encodeURIComponent(destId) + '/detail').then(function (d) {
    if (d.error) { box.innerHTML = '<div class="card"><button class="ghost" onclick="closeDestDetail()">← Kembali</button><p class="bad">' + esc(d.error) + '</p></div>'; return; }
    var c = d.destination;
    var st = d.stats || {};
    var qJobs = d.queue_jobs || [];
    var pJobs = d.published_jobs || [];
    var slots = (d.next_slots && d.next_slots.slots) || [];
    var isOwner = isAdminMe();
    var ownerOpts = agentsCache.map(function (a) {
      return '<option value="' + esc(a.username) + '"' + (a.username === c.owner_agent ? ' selected' : '') + '>' + esc(a.username) + '</option>';
    }).join('');

    var h = '<div class="card">' +
      '<div class="row" style="justify-content:space-between;margin-bottom:8px">' +
      '<div class="row"><button class="ghost" onclick="closeDestDetail()">← Semua Channel &amp; Page</button><h2 style="margin:0">' + esc(c.name) + '</h2><span class="badge">' + (c.platform === 'facebook' ? '📘 FB Page' : (c.platform === 'blogger' ? '📝 Blogger' : '▶️ YouTube')) + '</span></div>' +
      '<div class="row">' +
      '<button class="primary" data-act="createJobForDest" data-dest="' + esc(c.id) + '">＋ Buat Job Channel Ini</button>' +
      (isOwner && c.platform === 'youtube' ? '<button class="ghost" onclick="destYtOauth(\'' + esc(c.id) + '\')">🔑 Hubungkan / Re-auth YT</button>' : '') +
      (isOwner && c.platform === 'blogger' ? '<button class="ghost" onclick="destBloggerOauth(\'' + esc(c.id) + '\')">🔑 Hubungkan / Re-auth Blogger</button>' : '') +
      '</div></div>' +
      '<div class="muted">ID: <code>' + esc(c.id) + '</code> · Env Token: <code>' + esc(c.env_token_key) + '</code> ' +
      (c.has_token ? '<span class="ok">● Aktif</span>' : '<span class="bad">● Belum diset</span>') +
      (c.page_id ? (' · Page ID: <code>' + esc(c.page_id) + '</code>') : '') +
      (c.blog_domain ? (' · Blog: <code>' + esc(c.blog_domain) + '</code> (ID: <code>' + esc(c.blog_id || 'belum discovery') + '</code>)') : '') +
      ' · PIC: <b>' + esc(c.owner_agent || '-') + '</b> · Bahasa: <b>' + (c.language === 'id' ? 'Indonesia' : 'English') + '</b></div>' +
      (c.description ? '<p style="margin:8px 0 0;font-size:14px">' + esc(c.description) + '</p>' : '') +
      '<div id="destOauthBox" style="margin-top:8px"></div>' +
      '</div>';

    h += '<div class="stats">' +
      '<div class="stat"><b>' + (st.published_count || 0) + '</b><span>Video Terpublish</span></div>' +
      '<div class="stat"><b>' + (st.total_views || 0) + '</b><span>Total Views</span></div>' +
      '<div class="stat"><b>' + (st.total_likes || 0) + ' / ' + (st.total_comments || 0) + '</b><span>Likes / Komen</span></div>' +
      '<div class="stat"><b>' + (st.queued_count || 0) + '</b><span>Antrean (Queued)</span></div>' +
      '<div class="stat"><b>' + (st.pending_approval_count || 0) + ' / ' + (st.failed_count || 0) + '</b><span>Review / Gagal</span></div>' +
      '</div>';

    h += '<div class="card"><h2>Slot Tayang Berikutnya (' + esc((c.slots_wib || []).join(', ')) + ' WIB)</h2><div class="row">' +
      (slots.map(function (s) {
        return s.occupied
          ? '<span class="badge b-failed" title="' + esc(s.job && s.job.title || '') + '">✕ ' + esc(s.wib_date.slice(5) + ' ' + s.wib_time) + '</span>'
          : '<span class="badge b-posted">✓ ' + esc(s.wib_date.slice(5) + ' ' + s.wib_time) + ' WIB</span>';
      }).join('') || '<span class="muted">—</span>') + '</div></div>';

    h += '<div class="card"><h2>Antrean &amp; Draft Channel Ini (' + qJobs.length + ')</h2>' +
      (qJobs.length
        ? '<div class="tbl-wrap"><table><tr><th>Judul / File</th><th>Status</th><th>Jadwal</th></tr>' +
          qJobs.map(function (j) {
            return '<tr><td><b>' + esc(j.title || j.file) + '</b><br><span class="muted">' + esc(j.id) + ' · oleh ' + esc(j.created_by || '-') + '</span></td>' +
              '<td>' + badge(j.status) + '</td><td class="muted">' + (j.scheduled_at ? esc(fmtWib(j.scheduled_at_wib || j.scheduled_at)) : 'segera') + '</td></tr>';
          }).join('') + '</table></div>'
        : '<p class="muted">Tidak ada antrean aktif di channel ini.</p>') + '</div>';

    h += '<div class="card"><h2>Video Terpublish (' + pJobs.length + ')</h2>' +
      (pJobs.length
        ? '<div class="tbl-wrap"><table><tr><th>Judul</th><th>Views</th><th>Likes</th><th>Komen</th><th>Tayang</th><th></th></tr>' +
          pJobs.map(function (p) {
            return '<tr><td>' + esc(p.title) + (p.verification ? (p.verification.ok ? ' <span class="ok">✓</span>' : ' <span class="bad">🚨</span>') : '') + '</td>' +
              '<td>' + (p.views == null ? '—' : p.views) + '</td><td>' + (p.likes == null ? '—' : p.likes) + '</td><td>' + (p.comments == null ? '—' : p.comments) + '</td>' +
              '<td class="muted">' + (p.posted_at ? esc(new Date(p.posted_at).toLocaleDateString('id-ID')) : '—') + '</td>' +
              '<td>' + (p.url ? '<a href="' + esc(p.url) + '" target="_blank" rel="noopener">Buka ↗</a>' : '') + '</td></tr>';
          }).join('') + '</table></div>'
        : '<p class="muted">Belum ada video terpublish di channel ini.</p>') + '</div>';

    h += '<div class="card"><h2>Pengaturan, CTA &amp; Rule Channel' + (isOwner ? '' : ' (Read-Only)') + '</h2>' +
      '<div class="row"><div style="flex:1"><label>Nama</label><input id="dd-name" value="' + esc(c.name) + '"></div>' +
      '<div style="flex:1"><label>Agen PIC</label><select id="dd-owner">' + ownerOpts + '</select></div>' +
      '<div style="width:140px"><label style="display:block;margin-top:18px"><input type="checkbox" id="dd-active"' + (c.active !== false ? ' checked' : '') + ' style="width:auto"> Aktif</label></div></div>' +
      '<label>Keterangan / Deskripsi</label><input id="dd-desc" value="' + esc(c.description || '') + '">' +
      (c.platform === 'facebook'
        ? '<div class="row"><div style="flex:1"><label>Facebook Page ID</label><input id="dd-page-id" value="' + esc(c.page_id || '') + '"></div><div style="flex:1"><label>Update Page Token (kosongkan jika tetap)</label><input id="dd-token" type="password" placeholder="EAA..."></div></div>'
        : '') +
      '<div class="row"><div style="flex:1"><label>Bahasa</label><select id="dd-lang"><option value="en"' + (c.language === 'en' ? ' selected' : '') + '>English (en)</option><option value="id"' + (c.language === 'id' ? ' selected' : '') + '>Bahasa Indonesia (id)</option></select></div>' +
      '<div style="flex:1"><label>Default Privasi</label><select id="dd-priv"><option value="public"' + (c.privacy_default === 'public' ? ' selected' : '') + '>Public</option><option value="unlisted"' + (c.privacy_default === 'unlisted' ? ' selected' : '') + '>Unlisted</option><option value="private"' + (c.privacy_default === 'private' ? ' selected' : '') + '>Private</option></select></div>' +
      '<div style="flex:1"><label style="display:block;margin-top:18px"><input type="checkbox" id="dd-short"' + (c.is_short_default ? ' checked' : '') + ' style="width:auto"> Default Shorts</label></div></div>' +
      (c.platform === 'facebook'
        ? '<div class="note" style="margin:6px 0">⏳ <b>Pre-upload Terjadwal:</b> Facebook dijadwalkan untuk <b>Fase 2</b> (nonaktif saat ini, tetap upload just-in-time).</div>'
        : '<div style="margin:6px 0"><label style="display:block"><input type="checkbox" id="dd-preupload"' + (c.preupload_enabled ? ' checked' : '') + ' style="width:auto"> <b>Aktifkan Pre-upload Terjadwal</b> (upload duluan segera setelah approve, platform mempublikasikan tepat di jam jadwal)</label></div>') +
      '<div class="row"><div style="flex:1"><label>Audiens</label><input id="dd-aud" value="' + esc(c.audience || '') + '"></div><div style="flex:1"><label>Format</label><input id="dd-fmt" value="' + esc(c.format || '') + '"></div></div>' +
      '<div class="row"><div style="flex:1"><label>Jam Tayang WIB (pisah koma)</label><input id="dd-slots" value="' + esc((c.slots_wib || []).join(', ')) + '"></div><div style="width:140px"><label>Cadence/hari</label><input id="dd-cad" type="number" min="1" max="12" value="' + esc(c.cadence_per_day || 1) + '"></div></div>' +
      '<label>Aturan Judul</label><input id="dd-trules" value="' + esc(c.title_rules || '') + '">' +
      '<label>CTA</label><input id="dd-cta" value="' + esc(c.cta || '') + '">' +
      '<label>Hashtags</label><input id="dd-tags" value="' + esc(c.hashtags || '') + '">' +
      '<label>Template Caption</label><textarea id="dd-tpl" rows="2">' + esc(c.caption_template || '') + '</textarea>' +
      '<label>Catatan</label><input id="dd-notes" value="' + esc(c.notes || '') + '">' +
      (isOwner ? '<div class="row"><button class="primary" onclick="saveDestDetail(\'' + esc(c.id) + '\')">Simpan Pengaturan Channel</button><span id="dd-msg" class="muted"></span></div>' : '') +
      '</div>';

    box.innerHTML = h;
  });
}

function destBloggerOauth(destId) {
  var box = document.getElementById('destOauthBox');
  if (!box) return;
  box.innerHTML = '<p class="muted">membuat URL OAuth Google Blogger…</p>';
  api('/api/blogger/auth-url?channel=' + encodeURIComponent(destId)).then(function (d) {
    if (d.error) { box.innerHTML = '<p class="bad">' + esc(d.error) + '</p>'; return; }
    box.innerHTML = '<div class="note"><b>Hubungkan OAuth Blogger (' + esc(destId) + ')</b><br>' +
      '1. Buka link ini &amp; login akun pemilik blog (<code>yogihermawan1710@gmail.com</code>):<br><a href="' + esc(d.url) + '" target="_blank" rel="noopener">' + esc(d.url) + '</a><br>' +
      '<div style="margin-top:6px">2. Tempel URL redirect localhost (atau nilai <code>code</code>) — Blog ID akan ditemukan otomatis:<br>' +
      '<input id="destBloggerCode" placeholder="http://localhost/?code=..."><button class="primary" onclick="submitDestBloggerOauth(\'' + esc(destId) + '\')">Simpan Token &amp; Discover Blog</button> <span id="destBloggerMsg" class="muted"></span></div></div>';
  });
}

function submitDestBloggerOauth(destId) {
  var raw = (document.getElementById('destBloggerCode').value || '').trim();
  var m = raw.match(/[?&]code=([^&]+)/);
  var code = m ? decodeURIComponent(m[1]) : raw.replace(/^code=/, '');
  if (!code) { document.getElementById('destBloggerMsg').textContent = 'tempel dulu code-nya'; return; }
  api('/api/blogger/auth-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: destId, code: code }),
  }).then(function (d) {
    document.getElementById('destBloggerMsg').textContent = d.ok
      ? ('Token tersimpan ✓' + (d.blog_id ? (' · Blog ID: ' + d.blog_id) : ''))
      : ('Gagal: ' + (d.error || ''));
    if (d.ok) { loadDestinations(); openDestDetail(destId); }
  });
}

function destYtOauth(destId) {
  var box = document.getElementById('destOauthBox');
  if (!box) return;
  box.innerHTML = '<p class="muted">membuat URL OAuth Google…</p>';
  api('/api/analytics/yt-auth-url?channel=' + encodeURIComponent(destId)).then(function (d) {
    if (d.error) { box.innerHTML = '<p class="bad">' + esc(d.error) + '</p>'; return; }
    box.innerHTML = '<div class="note"><b>Hubungkan OAuth YouTube (' + esc(destId) + ')</b><br>' +
      '1. Buka link ini &amp; pilih akun Google channel tersebut:<br><a href="' + esc(d.url) + '" target="_blank" rel="noopener">' + esc(d.url) + '</a><br>' +
      '<div style="margin-top:6px">2. Tempel URL redirect localhost (atau nilai <code>code</code>):<br>' +
      '<input id="destOauthCode" placeholder="http://localhost/?code=..."><button class="primary" onclick="submitDestYtOauth(\'' + esc(destId) + '\')">Simpan Refresh Token</button> <span id="destOauthMsg" class="muted"></span></div></div>';
  });
}

function submitDestYtOauth(destId) {
  var raw = (document.getElementById('destOauthCode').value || '').trim();
  var m = raw.match(/[?&]code=([^&]+)/);
  var code = m ? decodeURIComponent(m[1]) : raw.replace(/^code=/, '');
  if (!code) { document.getElementById('destOauthMsg').textContent = 'tempel dulu code-nya'; return; }
  api('/api/analytics/yt-auth-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: destId, code: code }),
  }).then(function (d) {
    document.getElementById('destOauthMsg').textContent = d.ok ? 'Token tersimpan ✓' : ('Gagal: ' + (d.error || ''));
    if (d.ok) { loadDestinations(); openDestDetail(destId); }
  });
}

function saveDestDetail(destId) {
  var msg = document.getElementById('dd-msg');
  if (msg) msg.textContent = 'menyimpan…';
  var payload = {
    name: document.getElementById('dd-name').value,
    owner_agent: document.getElementById('dd-owner').value,
    active: document.getElementById('dd-active').checked,
    description: document.getElementById('dd-desc').value,
    language: document.getElementById('dd-lang').value,
    privacy_default: document.getElementById('dd-priv').value,
    is_short_default: document.getElementById('dd-short').checked,
    preupload_enabled: document.getElementById('dd-preupload') ? document.getElementById('dd-preupload').checked : undefined,
    audience: document.getElementById('dd-aud').value,
    format: document.getElementById('dd-fmt').value,
    slots_wib: document.getElementById('dd-slots').value.split(/[,\s]+/).filter(Boolean),
    cadence_per_day: parseInt(document.getElementById('dd-cad').value || '1', 10),
    title_rules: document.getElementById('dd-trules').value,
    cta: document.getElementById('dd-cta').value,
    hashtags: document.getElementById('dd-tags').value,
    caption_template: document.getElementById('dd-tpl').value,
    notes: document.getElementById('dd-notes').value,
  };
  var pidEl = document.getElementById('dd-page-id');
  if (pidEl) payload.page_id = pidEl.value;
  var tokEl = document.getElementById('dd-token');
  if (tokEl && tokEl.value.trim()) payload.token = tokEl.value.trim();

  api('/api/destinations/' + encodeURIComponent(destId), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(function (d) {
    if (d.destination) {
      if (msg) msg.textContent = 'Tersimpan ✓';
      loadDestinations();
      loadKnowledge();
    } else if (msg) {
      msg.textContent = 'Gagal: ' + (d.error || '');
    }
  });
}

// ---- Tim & Agen Hub + Rekap Detail Agen ----
function loadAgents() {
  api('/api/agents').then(function (d) {
    agentsCache = d.agents || [];
    var meObj = agentsCache.find(function (x) { return x.username === meUser; });
    if (meObj) {
      mePerms = { full_access: !!meObj.full_access, can_approve: !!meObj.can_approve, allow_self_approve: !!meObj.allow_self_approve };
    }
    syncDynamicDropdowns();
    var addBtn = document.getElementById('btnShowAddAgent');
    if (addBtn) addBtn.classList.toggle('hidden', !isAdminMe());
    var faWrap = document.getElementById('na-full-access');
    if (faWrap && faWrap.parentElement) faWrap.parentElement.classList.toggle('hidden', meUser !== 'yogi');
    var grid = document.getElementById('agentCardsGrid');
    if (!grid) return;
    grid.innerHTML = agentsCache.map(function (a) {
      var st = a.stats || {};
      var destPills = (a.destinations || []).map(function (x) { return '<span class="badge">' + esc(x.id) + '</span>'; }).join(' ') || '<span class="muted">belum ada channel</span>';
      var permBadge = a.full_access
        ? '<span class="badge b-posted">👑 Full Akses</span>'
        : (a.can_approve
          ? (a.allow_self_approve ? '<span class="badge b-posted">⚡ Full Approver</span>' : '<span class="badge b-queued">✓ Approver</span>')
          : '');
      return '<div class="entity-card' + (a.disabled ? ' inactive' : '') + '" data-act="openAgentDetail" data-agent="' + esc(a.username) + '">' +
        '<div class="entity-title"><span><span class="dot' + (a.online ? ' on' : '') + '" style="margin-right:6px"></span>' + esc(a.display_name) + '</span><span class="row" style="gap:4px"><span class="badge">' + esc(a.role) + '</span>' + permBadge + '</span></div>' +
        '<div class="muted" style="font-size:12px"><code>@' + esc(a.username) + '</code> · ' + (a.online ? '<span class="ok">online</span>' : esc(fmtAgo(a.last_seen))) + (a.disabled ? ' · <b class="bad">NONAKTIF</b>' : '') + '</div>' +
        '<div class="muted" style="font-size:12px">' + esc(a.description || '—') + '</div>' +
        '<div>' + destPills + '</div>' +
        '<div class="entity-kpis">' +
        '<div class="entity-kpi"><b>' + (st.jobs_posted || 0) + '</b><span>Publish</span></div>' +
        '<div class="entity-kpi"><b>' + (st.tasks_active || 0) + '/' + (st.tasks_completed || 0) + '</b><span>Tugas</span></div>' +
        '<div class="entity-kpi"><b>' + (st.ai_today || 0) + '</b><span>AI Hari Ini</span></div>' +
        '</div></div>';
    }).join('');
  }).catch(function () {});
}

function toggleAddAgentForm(force) {
  var el = document.getElementById('addAgentCard');
  if (!el) return;
  if (typeof force === 'boolean') el.classList.toggle('hidden', !force);
  else el.classList.toggle('hidden');
}

function submitNewAgent() {
  var msg = document.getElementById('na-msg');
  msg.textContent = 'menyimpan…';
  api('/api/agents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: document.getElementById('na-user').value,
      display_name: document.getElementById('na-name').value,
      role: document.getElementById('na-role').value,
      password: document.getElementById('na-pass').value,
      description: document.getElementById('na-desc').value,
      full_access: !!(document.getElementById('na-full-access') && document.getElementById('na-full-access').checked),
      can_approve: !!(document.getElementById('na-can-approve') && document.getElementById('na-can-approve').checked),
      allow_self_approve: !!(document.getElementById('na-self-approve') && document.getElementById('na-self-approve').checked),
      generate_token: document.getElementById('na-gen-tok').checked,
    }),
  }).then(function (d) {
    if (d.ok) {
      msg.textContent = '';
      document.getElementById('na-user').value = '';
      document.getElementById('na-name').value = '';
      document.getElementById('na-pass').value = '';
      document.getElementById('na-desc').value = '';
      var fa = document.getElementById('na-full-access'); if (fa) fa.checked = false;
      var ca = document.getElementById('na-can-approve'); if (ca) ca.checked = false;
      var sa = document.getElementById('na-self-approve'); if (sa) sa.checked = false;
      toggleAddAgentForm(false);
      if (d.token) {
        document.getElementById('newAgentTokenBox').innerHTML =
          '<div class="note"><b>Agen @' + esc(d.agent.username) + ' berhasil dibuat!</b> Salin Bearer Token sekarang:<br>' +
          '<input readonly value="' + esc(d.token) + '" onclick="this.select()" style="font-family:monospace;font-size:13px"></div>';
      }
      loadAgents();
    } else {
      msg.textContent = 'Gagal: ' + (d.error || '');
    }
  }).catch(function (e) { msg.textContent = 'Gagal: ' + (e.message || e); });
}

function closeAgentDetail() {
  currentDetailAgent = null;
  document.getElementById('agentDetailView').classList.add('hidden');
  document.getElementById('agentGridView').classList.remove('hidden');
  loadAgents();
}

function openAgentDetail(username) {
  currentDetailAgent = username;
  document.getElementById('agentGridView').classList.add('hidden');
  var box = document.getElementById('agentDetailView');
  box.classList.remove('hidden');
  box.innerHTML = '<div class="card"><p class="muted">memuat rekap detail @' + esc(username) + '…</p></div>';
  api('/api/agents/' + encodeURIComponent(username) + '/detail').then(function (d) {
    if (d.error) { box.innerHTML = '<div class="card"><button class="ghost" onclick="closeAgentDetail()">← Kembali</button><p class="bad">' + esc(d.error) + '</p></div>'; return; }
    var a = d.agent;
    var st = d.stats || {};
    var dests = d.destinations || [];
    var isOwner = isAdminMe() && (a.username !== 'yogi' || meUser === 'yogi');

    var permTag = a.full_access
      ? '<span class="badge b-posted">👑 Full Akses KontenHub</span>'
      : (a.can_approve
        ? (a.allow_self_approve ? '<span class="badge b-posted">⚡ Full Approver</span>' : '<span class="badge b-queued">✓ Approver Konten</span>')
        : '<span class="badge b-draft">Kontributor</span>');

    var h = '<div class="card">' +
      '<div class="row" style="justify-content:space-between;margin-bottom:8px">' +
      '<div class="row"><button class="ghost" onclick="closeAgentDetail()">← Semua Tim &amp; Agen</button><h2 style="margin:0"><span class="dot' + (a.online ? ' on' : '') + '" style="margin-right:6px"></span>' + esc(a.display_name) + '</h2><span class="badge">' + esc(a.role) + '</span>' + permTag + '</div>' +
      '<span class="muted"><code>@' + esc(a.username) + '</code> · ' + (a.online ? '<span class="ok">online</span>' : esc(fmtAgo(a.last_seen))) + '</span>' +
      '</div>' +
      (a.description ? '<p style="margin:6px 0">' + esc(a.description) + '</p>' : '') +
      '<div class="row" style="margin-top:6px"><span class="muted">Channel / Page yang dipegang:</span>' +
      (dests.length
        ? dests.map(function (c) { return '<button type="button" class="ref-chip" onclick="showView(\'content\',\'channels\');setTimeout(function(){openDestDetail(\'' + esc(c.id) + '\');},120)">' + (c.platform === 'facebook' ? '📘 ' : '▶️ ') + esc(c.name) + ' ↗</button>'; }).join('')
        : '<span class="muted">belum ada</span>') +
      '</div></div>';

    h += '<div class="stats">' +
      '<div class="stat"><b>' + (st.jobs_posted || 0) + '</b><span>Job Terpublish</span></div>' +
      '<div class="stat"><b>' + ((st.jobs_queued || 0) + (st.jobs_pending || 0)) + '</b><span>Antre / Review</span></div>' +
      '<div class="stat"><b>' + (st.tasks_completed || 0) + ' / ' + (st.tasks_active || 0) + '</b><span>Tugas Selesai / Aktif</span></div>' +
      '<div class="stat"><b>' + (st.ai_today || 0) + ' / ' + (st.ai_quota || 50) + '</b><span>Kuota AI Hari Ini</span></div>' +
      '</div>';

    h += '<div class="card"><h2>Aktivitas Terakhir @' + esc(a.username) + '</h2>' +
      ((d.recent_activity || []).length
        ? d.recent_activity.map(function (ev) {
            return '<div class="muted" style="padding:3px 0">' + esc(new Date(ev.at).toLocaleString('id-ID')) + ' · <b>' + esc(ev.type) + '</b> ' + esc(ev.detail || '') + '</div>';
          }).join('')
        : '<p class="muted">Belum ada aktivitas tercatat.</p>') + '</div>';

    if (isOwner) {
      h += '<div class="card"><h2>Kelola Agen &amp; Akses API (Owner)</h2>' +
        '<div class="row"><div style="flex:1"><label>Nama Tampilan</label><input id="ad-name" value="' + esc(a.display_name) + '"></div>' +
        '<div style="flex:1"><label>Peran (Role)</label><input id="ad-role" value="' + esc(a.role) + '"></div></div>' +
        '<label>Keterangan Tugas</label><input id="ad-desc" value="' + esc(a.description || '') + '">' +
        (a.username !== 'yogi'
          ? '<div style="margin:8px 0;padding:10px 12px;border:1px solid var(--border);border-radius:10px;background:var(--bg)">' +
            (meUser === 'yogi'
              ? '<label style="display:block;margin:0 0 6px;font-weight:700"><input type="checkbox" id="ad-full-access"' + (a.full_access ? ' checked' : '') + ' style="width:auto" onchange="onFullAccessToggle(\'ad\')"> 👑 Full Akses Kontrol Penuh KontenHub (Pengaturan, Channel/Page, OAuth, Telegram, Agen, Token, Approval Penuh)</label>'
              : (a.full_access ? '<div class="ok" style="margin-bottom:6px;font-weight:700">👑 Agen ini memiliki Full Akses Kontrol Penuh</div>' : '')) +
            '<div class="row">' +
            '<label style="margin:0"><input type="checkbox" id="ad-can-approve"' + (a.can_approve ? ' checked' : '') + ' style="width:auto"> ✅ Boleh Review, Revisi &amp; Approve Konten (sebelum publish)</label>' +
            '<label style="margin:0"><input type="checkbox" id="ad-self-approve"' + (a.allow_self_approve ? ' checked' : '') + ' style="width:auto"> ⚡ Boleh Self-Approve (termasuk konten buatan sendiri)</label>' +
            '</div></div>'
          : '') +
        '<div class="row"><div style="flex:1"><label>Reset Password (kosongkan jika tetap)</label><input id="ad-pass" type="password" placeholder="password baru…"></div>' +
        (a.username !== 'yogi' ? '<div style="width:160px"><label style="display:block;margin-top:18px"><input type="checkbox" id="ad-dis"' + (a.disabled ? ' checked' : '') + ' style="width:auto"> Nonaktifkan Akun</label></div>' : '') + '</div>' +
        '<div class="row" style="margin-top:6px"><button class="primary" onclick="saveAgentDetail(\'' + esc(a.username) + '\')">Simpan Profil Agen</button><span id="ad-msg" class="muted"></span></div>' +
        '<div style="margin-top:12px;padding-top:12px;border-top:1px solid #f3f4f6" class="row">' +
        '<span>Bearer Token: ' + (a.has_token ? '<span class="badge b-posted">' + esc(a.token_preview) + '</span>' : '<span class="badge b-draft">Belum ada</span>') + '</span>' +
        '<button class="ghost" data-act="genAgentToken" data-agent="' + esc(a.username) + '">' + (a.has_token ? '↻ Putar Token' : '🔑 Buat Token') + '</button>' +
        (a.has_token ? '<button class="danger" data-act="revokeAgentToken" data-agent="' + esc(a.username) + '">Cabut Token</button>' : '') +
        '</div><div id="agentDetailTokenOut" style="margin-top:8px"></div></div>';
    }
    box.innerHTML = h;
  });
}

function saveAgentDetail(username) {
  var msg = document.getElementById('ad-msg');
  if (msg) msg.textContent = 'menyimpan…';
  var payload = {
    display_name: document.getElementById('ad-name').value,
    role: document.getElementById('ad-role').value,
    description: document.getElementById('ad-desc').value,
  };
  var passEl = document.getElementById('ad-pass');
  if (passEl && passEl.value.trim()) payload.password = passEl.value.trim();
  var disEl = document.getElementById('ad-dis');
  if (disEl) payload.disabled = disEl.checked;
  var faEl = document.getElementById('ad-full-access');
  if (faEl) payload.full_access = faEl.checked;
  var caEl = document.getElementById('ad-can-approve');
  if (caEl) payload.can_approve = caEl.checked;
  var saEl = document.getElementById('ad-self-approve');
  if (saEl) payload.allow_self_approve = saEl.checked;
  api('/api/agents/' + encodeURIComponent(username), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(function (d) {
    if (d.ok) { if (msg) msg.textContent = 'Tersimpan ✓'; loadAgents(); openAgentDetail(username); }
    else if (msg) msg.textContent = 'Gagal: ' + (d.error || '');
  });
}

function loadAgentSettings() {
  var box = document.getElementById('agentSettingsList');
  if (!box) return;
  if (!isAdminMe()) {
    box.innerHTML = '<p class="muted">Hanya owner (<b>yogi</b>) atau agen <b>👑 Full Akses</b> yang dapat mengelola token &amp; webhook agen.</p>';
    return;
  }
  api('/api/settings/agents').then(function (d) {
    if (d.error) { box.innerHTML = '<p class="muted">' + esc(d.error) + '</p>'; return; }
    var list = d.agents || [];
    box.innerHTML = list.map(function (a) {
      return '<div style="border-top:1px solid #f3f4f6;padding:10px 0">' +
        '<div class="row" style="justify-content:space-between">' +
        '<div><b>' + esc(a.user) + '</b> ' + (a.has_token ? '<span class="badge b-posted">Token aktif (' + esc(a.token_preview) + ')</span>' : '<span class="badge b-draft">Belum ada token</span>') + '</div>' +
        '<div class="row">' +
        '<button class="ghost" data-act="genAgentToken" data-agent="' + esc(a.user) + '">' + (a.has_token ? '↻ Putar Token' : '🔑 Buat Token') + '</button>' +
        (a.has_token ? '<button class="danger" data-act="revokeAgentToken" data-agent="' + esc(a.user) + '">Cabut</button>' : '') +
        '</div></div>' +
        '<div class="row" style="margin-top:6px">' +
        '<input id="wh-' + esc(a.user) + '" value="' + esc(a.webhook_url || '') + '" placeholder="URL Webhook opsional (mis. http://agent-host:PORT/trigger)" style="flex:1">' +
        '<button class="ghost" data-act="saveAgentWebhook" data-agent="' + esc(a.user) + '">Simpan Webhook</button>' +
        (a.webhook_url ? '<button class="ghost" data-act="testAgentWebhook" data-agent="' + esc(a.user) + '">🔔 Tes</button>' : '') +
        '</div><div id="wh-msg-' + esc(a.user) + '" class="muted"></div></div>';
    }).join('');
  }).catch(function () { box.textContent = 'Gagal memuat pengaturan agen.'; });
}

function genAgentToken(name) {
  if (!confirm('Buat / putar Bearer Token baru untuk agen ' + name + '? (Token lama akan langsung tidak berlaku)')) return;
  api('/api/settings/agents/' + encodeURIComponent(name) + '/token', { method: 'POST' }).then(function (d) {
    if (d.token) {
      var bannerHtml =
        '<div class="note"><b>Token baru untuk ' + esc(name) + '</b> (salin sekarang, hanya tampil sekali):<br>' +
        '<input readonly value="' + esc(d.token) + '" onclick="this.select()" style="font-family:monospace;font-size:13px">' +
        '<div class="muted">Header: <code>Authorization: Bearer ' + esc(d.token) + '</code></div></div>';
      var b1 = document.getElementById('agentTokenBanner'); if (b1) b1.innerHTML = bannerHtml;
      var b2 = document.getElementById('agentDetailTokenOut'); if (b2) b2.innerHTML = bannerHtml;
      loadAgentSettings();
      loadAgents();
    } else {
      alert(d.error || 'gagal buat token');
    }
  });
}

function revokeAgentToken(name) {
  if (!confirm('Cabut Bearer Token untuk agen ' + name + '?')) return;
  api('/api/settings/agents/' + encodeURIComponent(name) + '/token', { method: 'DELETE' }).then(function () {
    document.getElementById('agentTokenBanner').innerHTML = '';
    loadAgentSettings();
  });
}

function saveAgentWebhook(name) {
  var inp = document.getElementById('wh-' + name);
  var msg = document.getElementById('wh-msg-' + name);
  if (msg) msg.textContent = 'menyimpan…';
  api('/api/settings/agents/' + encodeURIComponent(name) + '/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ webhook_url: inp ? inp.value.trim() : '' }),
  }).then(function (d) {
    if (d.ok) { if (msg) msg.textContent = 'Webhook tersimpan ✓'; loadAgentSettings(); }
    else if (msg) msg.textContent = 'Gagal: ' + (d.error || '');
  });
}

function testAgentWebhook(name) {
  var msg = document.getElementById('wh-msg-' + name);
  if (msg) msg.textContent = 'mengirim tes…';
  api('/api/settings/agents/' + encodeURIComponent(name) + '/webhook/test', { method: 'POST' }).then(function (d) {
    if (msg) msg.textContent = d.ok ? 'Webhook tes terkirim ✓ (HTTP ' + (d.status || 200) + ')' : ('Gagal: ' + (d.error || 'belum diset'));
  });
}

function loadTelegramStatus() {
  api('/api/settings/telegram').then(function (d) {
    document.getElementById('tgStatus').innerHTML = d.configured
      ? '<span class="ok">● Aktif</span> (Chat ID: ' + esc(d.chat_id) + ') — mengirim notifikasi saat job gagal, permintaan approval, revisi, dan @mention diskusi.'
      : '<span class="muted">● Belum dikonfigurasi (opsional). Isi Bot Token &amp; Chat ID untuk mengaktifkan.</span>';
    document.getElementById('tg-chat').value = d.chat_id || '';
  }).catch(function () {});
}

function saveTelegram() {
  document.getElementById('tgMsg').textContent = 'menyimpan…';
  api('/api/settings/telegram', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bot_token: document.getElementById('tg-token').value,
      chat_id: document.getElementById('tg-chat').value,
    }),
  }).then(function (d) {
    if (d.error) document.getElementById('tgMsg').textContent = d.error;
    else {
      document.getElementById('tg-token').value = '';
      document.getElementById('tgMsg').textContent = 'Tersimpan.';
      loadTelegramStatus();
      loadHealth();
    }
  }).catch(function (e) { document.getElementById('tgMsg').textContent = 'Gagal: ' + (e.message || e); });
}

function testTelegram() {
  document.getElementById('tgMsg').textContent = 'mengirim tes…';
  api('/api/settings/telegram/test', { method: 'POST' }).then(function (d) {
    document.getElementById('tgMsg').textContent = d.ok ? 'Pesan tes terkirim ✓' : ('Gagal: ' + (d.error || 'belum dikonfigurasi'));
  }).catch(function (e) { document.getElementById('tgMsg').textContent = 'Gagal: ' + (e.message || e); });
}

function onAiTargetChange() {
  var t = document.getElementById('a-target').value;
  var l = document.getElementById('a-lang');
  if (l.value === 'auto') l.options[0].text = 'Otomatis (' + (t === 'yt-askhila' ? 'Bahasa Indonesia' : 'English') + ')';
}

function draftCaption() {
  document.getElementById('amsg').textContent = 'AI lagi nulis…';
  api('/api/ai/draft-caption', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: document.getElementById('a-title').value,
      target: document.getElementById('a-target').value,
      language: document.getElementById('a-lang').value,
    }),
  }).then(function (d) {
    if (d.caption) {
      document.getElementById('a-out').value = d.caption;
      document.getElementById('amsg').textContent = d.language === 'id' ? 'Caption Bahasa Indonesia.' : 'Caption English.';
    } else {
      document.getElementById('amsg').textContent = d.error || 'gagal';
    }
    loadAiUsage();
  }).catch(function (e) { document.getElementById('amsg').textContent = 'Gagal: ' + (e.message || e); });
}

function appendTemplateToAi() {
  var txt = getTemplateText(document.getElementById('a-target').value);
  if (!txt) { document.getElementById('amsg').textContent = 'Template belum tersedia.'; return; }
  var el = document.getElementById('a-out');
  el.value = (el.value ? el.value.trimEnd() + '\n\n' : '') + txt;
  document.getElementById('amsg').textContent = 'Template disisipkan.';
}

function copyCaption() {
  var t = document.getElementById('a-out');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(t.value).then(function () {
      document.getElementById('amsg').textContent = 'Caption disalin.';
    }).catch(function () {
      t.select(); document.execCommand('copy');
      document.getElementById('amsg').textContent = 'Caption disalin.';
    });
  } else {
    t.select(); document.execCommand('copy');
    document.getElementById('amsg').textContent = 'Caption disalin.';
  }
}

function useCaption() {
  document.getElementById('f-caption').value = document.getElementById('a-out').value;
  document.getElementById('f-title').value = document.getElementById('a-title').value;
  setSelectedTargets([document.getElementById('a-target').value]);
  showView('content', 'create');
}

// ---- AI Copy Generator (Job, Edit Job & Tugas), Hybrid Thumbnail AI, Content Bank & Morning Brief Schedule ----
function updateThumbPreview(inputId, previewId) {
  var inp = document.getElementById(inputId);
  var box = document.getElementById(previewId);
  if (!inp || !box) return;
  var val = String(inp.value || '').trim();
  if (!val) { box.innerHTML = ''; return; }
  box.innerHTML = '<img src="/api/thumbnails/view?path=' + encodeURIComponent(val) + '&t=' + Date.now() + '" alt="Preview thumbnail" style="max-width:320px;width:100%;border-radius:10px;border:1px solid var(--border)" onerror="this.style.display=\'none\'">' +
    '<div class="muted" style="font-size:12px;margin-top:4px"><code>' + esc(val) + '</code></div>';
}

function generateJobCopyAi(mode) {
  var isEdit = mode === 'edit';
  var msgEl = document.getElementById(isEdit ? 'ej-ai-msg' : 'f-ai-msg');
  var targets = isEdit
    ? [document.getElementById('ej-target') ? document.getElementById('ej-target').value : 'fb-moodbyte']
    : getSelectedTargets();
  if (!targets.length) {
    if (msgEl) msgEl.textContent = 'Pilih minimal satu target dulu.';
    return;
  }
  var file = isEdit
    ? (document.getElementById('ej-file') ? document.getElementById('ej-file').value : '')
    : (document.getElementById('f-file') ? document.getElementById('f-file').value : '');
  var titleEl = document.getElementById(isEdit ? 'ej-title' : 'f-title');
  var capEl = document.getElementById(isEdit ? 'ej-caption' : 'f-caption');
  var briefEl = document.getElementById(isEdit ? 'ej-ai-brief' : 'f-ai-brief');
  var hookEl = document.getElementById(isEdit ? 'ej-thumb-hook' : 'f-thumb-hook');
  if (msgEl) msgEl.textContent = 'Otak AI sedang menyusun deskripsi & hashtag…';
  api('/api/ai/generate-copy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targets: targets,
      target: targets[0],
      file: file,
      title: titleEl ? titleEl.value : '',
      current_caption: capEl ? capEl.value : '',
      brief: briefEl ? briefEl.value : '',
    }),
  }).then(function (d) {
    if (d.error) { if (msgEl) msgEl.textContent = 'Gagal: ' + d.error; return; }
    if (titleEl && d.title) titleEl.value = d.title;
    if (capEl && d.full_caption) capEl.value = d.full_caption;
    if (hookEl && d.hook_text && !hookEl.value) hookEl.value = d.hook_text;
    if (msgEl) msgEl.textContent = '✓ Deskripsi AI siap (' + (d.language === 'id' ? 'ID' : 'EN') + (d.model ? ' · ' + d.model : '') + ')';
    if (!isEdit) schedulePrecheckDebounced();
  }).catch(function (e) { if (msgEl) msgEl.textContent = 'Gagal: ' + (e.message || e); });
}

function generateThumbnailAi(mode, genMode) {
  var isEdit = mode === 'edit';
  var msgEl = document.getElementById(isEdit ? 'ej-thumb-msg' : 'f-thumb-msg');
  var file = isEdit
    ? (document.getElementById('ej-file') ? document.getElementById('ej-file').value : '')
    : (document.getElementById('f-file') ? document.getElementById('f-file').value : '');
  var targets = isEdit
    ? [document.getElementById('ej-target') ? document.getElementById('ej-target').value : 'yt-moodbyte']
    : getSelectedTargets();
  var ytTarget = targets.find(function (t) {
    var d = destinationsCache.find(function (x) { return x.id === t; });
    return d ? d.platform === 'youtube' : t.indexOf('yt-') === 0;
  }) || targets[0] || 'yt-moodbyte';
  var title = document.getElementById(isEdit ? 'ej-title' : 'f-title').value;
  var hook = document.getElementById(isEdit ? 'ej-thumb-hook' : 'f-thumb-hook').value;
  var sec = document.getElementById(isEdit ? 'ej-thumb-sec' : 'f-thumb-sec').value;
  if (genMode === 'frame' && !file) {
    if (msgEl) msgEl.textContent = 'Pilih file video NAS dulu untuk mode Frame Video.';
    return;
  }
  if (msgEl) msgEl.textContent = genMode === 'ai_image' ? 'Otak AI sedang menggambar thumbnail (bisa 15–45 dtk)…' : 'Membuat thumbnail HD dari frame video…';
  api('/api/ai/generate-thumbnail', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: file,
      target: ytTarget,
      title: title,
      hook_text: hook,
      timestamp_sec: sec,
      mode: genMode,
    }),
  }).then(function (d) {
    if (d.error) { if (msgEl) msgEl.textContent = 'Gagal: ' + d.error; return; }
    var inpId = isEdit ? 'ej-thumb' : 'f-thumb';
    var prevId = isEdit ? 'ej-thumb-preview' : 'f-thumb-preview';
    var inp = document.getElementById(inpId);
    if (inp) inp.value = d.thumbnail_path;
    var hookEl = document.getElementById(isEdit ? 'ej-thumb-hook' : 'f-thumb-hook');
    if (hookEl && d.hook_text && !hookEl.value) hookEl.value = d.hook_text;
    loadThumbnails();
    updateThumbPreview(inpId, prevId);
    if (msgEl) msgEl.textContent = '✓ Thumbnail AI siap (' + d.mode_used + ')' + (d.note ? ' · ' + d.note : '');
  }).catch(function (e) { if (msgEl) msgEl.textContent = 'Gagal: ' + (e.message || e); });
}

function generateTaskCopyAi() {
  var msg = document.getElementById('t-ai-msg');
  var target = document.getElementById('t-ai-target') ? document.getElementById('t-ai-target').value : 'fb-moodbyte';
  var title = document.getElementById('t-title').value;
  var desc = document.getElementById('t-desc').value;
  if (!title && !desc) { if (msg) msg.textContent = 'Isi judul atau topik tugas dulu.'; return; }
  if (msg) msg.textContent = 'Otak AI sedang menyusun deskripsi & hashtag…';
  api('/api/ai/generate-copy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: target, title: title, brief: desc }),
  }).then(function (d) {
    if (d.error) { if (msg) msg.textContent = 'Gagal: ' + d.error; return; }
    var out = 'Target: ' + d.target + '\nJudul disarankan: ' + (d.title || title) + '\n\n' + (d.full_caption || '');
    document.getElementById('t-desc').value = out;
    if (msg) msg.textContent = '✓ Deskripsi AI siap ditempel ke tugas.';
  }).catch(function (e) { if (msg) msg.textContent = 'Gagal: ' + (e.message || e); });
}

function taskAiCopy(taskId) {
  var t = tasksCache.find(function (x) { return x.id === taskId; });
  if (!t) return;
  var defaultTarget = (t.payload && t.payload.target) || (destinationsCache[0] && destinationsCache[0].id) || 'fb-moodbyte';
  var target = prompt('Target Page/Channel untuk deskripsi AI (mis. fb-moodbyte / yt-moodbyte / yt-askhila):', defaultTarget);
  if (!target) return;
  api('/api/ai/generate-copy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: target.trim(), title: t.title, brief: t.description || '' }),
  }).then(function (d) {
    if (d.error) { alert('Gagal: ' + d.error); return; }
    var draft = 'Judul: ' + (d.title || '') + '\n\n' + (d.full_caption || '');
    if (confirm('Deskripsi AI siap! Mau langsung serahkan sebagai hasil tugas "' + t.title + '"?\n\n' + draft.slice(0, 400))) {
      api('/api/office/tasks/' + encodeURIComponent(taskId) + '/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ result: draft, note: 'Dibantu Otak AI (' + d.target + ')' }),
      }).then(function () { loadTasks(); });
    } else {
      prompt('Salin deskripsi AI hasil generate:', draft);
    }
  });
}

function loadContentBank() {
  var box = document.getElementById('contentBankList');
  if (!box) return;
  var tf = document.getElementById('cb-target') ? document.getElementById('cb-target').value : '';
  var sf = document.getElementById('cb-status') ? document.getElementById('cb-status').value : '';
  var qs = [];
  if (tf) qs.push('target=' + encodeURIComponent(tf));
  if (sf) qs.push('status=' + encodeURIComponent(sf));
  api('/api/content-bank/persib-facts').then(function (pf) {
    var pfBox = document.getElementById('cbPersibFacts');
    if (!pfBox) return;
    if (pf && pf.standings) {
      var s = pf.standings;
      pfBox.style.display = 'block';
      pfBox.innerHTML = '📊 <b>Data Live Persib (' + esc(s.source_name) + ', per ' + esc(s.data_date) + '):</b> Peringkat <b>#' + esc(s.rank) + '</b> · <b>' + esc(s.points) + ' poin</b>' +
        (s.played != null ? (' · ' + esc(s.played) + ' laga (' + esc(s.wins) + 'M-' + esc(s.draws) + 'S-' + esc(s.losses) + 'K, SG ' + esc(s.gd) + ')') : '') +
        ' · <a href="' + esc(s.source_url) + '" target="_blank" rel="noopener">Sumber resmi ↗</a>';
    } else {
      pfBox.style.display = 'none';
    }
  }).catch(function () {});

  api('/api/content-bank' + (qs.length ? '?' + qs.join('&') : '')).then(function (d) {
    contentBankCache = d.items || [];
    if (!contentBankCache.length) {
      box.innerHTML = '<p class="muted">Belum ada ide di Bank Konten untuk filter ini. Klik <b>🔍 Riset Konten Ramai Sekarang</b> agar Otak AI meriset tren.</p>';
      return;
    }
    box.innerHTML = contentBankCache.map(function (it) {
      var confCls = it.confidence === 'tinggi' ? 'b-posted' : (it.confidence === 'rendah' ? 'b-failed' : 'b-queued');
      var factBadge = it.fact_status === 'verified' ? '<span class="badge b-posted">✓ Fakta Terverifikasi</span>'
        : (it.fact_status === 'unverified' ? '<span class="badge b-pending_approval">⚠️ Unverified</span>'
        : (it.fact_status === 'false' ? '<span class="badge b-failed">✕ Fakta Salah</span>' : ''));
      var srcHtml = it.source_name
        ? ('<div class="muted" style="margin-top:4px;font-size:12px">📌 Sumber: ' +
            (it.source_url ? '<a href="' + esc(it.source_url) + '" target="_blank" rel="noopener">' + esc(it.source_name) + ' ↗</a>' : '<b>' + esc(it.source_name) + '</b>') +
            ' · Riset: ' + esc(it.research_date || '-') + (it.data_date ? (' · Data: ' + esc(it.data_date)) : '') + '</div>')
        : '<div class="bad" style="margin-top:4px;font-size:12px">⚠️ Sumber tidak spesifik (confidence rendah)</div>';
      var flagsHtml = (it.flags && it.flags.length)
        ? '<div class="bad" style="margin-top:4px;font-size:12px">🚩 ' + esc(it.flags.join(' | ')) + '</div>' : '';
      var rejHtml = it.reject_reason
        ? '<div class="bad" style="margin-top:4px;font-size:12px"><b>Alasan Ditolak:</b> ' + esc(it.reject_reason) + '</div>' : '';
      return '<div class="card" style="margin:8px 0">' +
        '<div class="row" style="justify-content:space-between">' +
        '<div class="row" style="gap:6px"><b>' + esc(it.title) + '</b> <span class="badge">' + esc(it.target) + '</span> ' + badge(it.status) + ' <span class="badge ' + confCls + '">conf: ' + esc(it.confidence || 'sedang') + '</span> ' + factBadge + '</div>' +
        '<span class="muted">' + esc(it.created_by || 'ai') + ' · ' + esc(fmtWib(it.created_at, true)) + '</span>' +
        '</div>' +
        (it.hook ? '<div style="margin-top:4px"><b>Hook / Thumbnail:</b> ' + esc(it.hook) + '</div>' : '') +
        (it.angle ? '<div style="margin-top:4px">' + esc(it.angle) + '</div>' : '') +
        (it.why_trending ? '<div class="muted" style="margin-top:4px">🔥 ' + esc(it.why_trending) + '</div>' : '') +
        srcHtml + rejHtml + flagsHtml +
        '<div class="row" style="margin-top:8px">' +
        ((it.status === 'idea' || it.status === 'unverified') && it.fact_status !== 'false' ? '<button class="success" data-act="cbApprove" data-id="' + esc(it.id) + '">✓ Approve Ide</button>' : '') +
        (it.status === 'approved' ? '<button class="primary" data-act="cbToTask" data-id="' + esc(it.id) + '">📋 Jadikan Tugas Agen</button>' : '') +
        (it.status !== 'rejected' && it.status !== 'task' ? '<button class="ghost" data-act="cbReject" data-id="' + esc(it.id) + '">✕ Tolak</button>' : '') +
        (it.status === 'task' ? '<button class="ghost" data-act="cbMarkProduced" data-id="' + esc(it.id) + '">✓ Tandai Diproduksi</button>' : '') +
        '<button class="danger" data-act="cbDelete" data-id="' + esc(it.id) + '">Hapus</button>' +
        '</div></div>';
    }).join('');
  }).catch(function (e) { box.innerHTML = '<p class="bad">Gagal memuat Bank Konten: ' + esc(e && e.message || e) + '</p>'; });
}

function runAiResearchNow() {
  var msg = document.getElementById('cb-msg');
  var target = document.getElementById('cb-target') ? document.getElementById('cb-target').value : '';
  var topic = document.getElementById('cb-topic') ? document.getElementById('cb-topic').value : '';
  if (msg) msg.textContent = 'Otak AI sedang meriset sumber live (I.League + Google Trends) & memeriksa 7 gerbang kualitas…';
  api('/api/content-bank/research', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: target, topic: topic }),
  }).then(function (d) {
    if (d.error) { if (msg) msg.textContent = 'Gagal: ' + d.error; return; }
    var rdy = d.ready_count || 0;
    var unv = d.unverified_count || 0;
    var rej = (d.rejected || []).length;
    var dup = (d.duplicates || []).length;
    if (msg) msg.textContent = '✓ Riset selesai: ' + rdy + ' ide lolos, ' + unv + ' unverified, ' + rej + ' ditolak gerbang kualitas, ' + dup + ' duplikat.';
    loadContentBank();
  }).catch(function (e) { if (msg) msg.textContent = 'Gagal: ' + (e.message || e); });
}

function addManualContentIdea() {
  var msg = document.getElementById('cb-msg');
  var title = document.getElementById('cb-new-title').value;
  if (!title.trim()) { if (msg) msg.textContent = 'Isi judul ide dulu.'; return; }
  api('/api/content-bank', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: document.getElementById('cb-new-target').value || 'fb-moodbyte',
      title: title,
      hook: document.getElementById('cb-new-hook').value,
      angle: document.getElementById('cb-new-angle').value,
      source_name: document.getElementById('cb-new-source') ? document.getElementById('cb-new-source').value : '',
      source_url: document.getElementById('cb-new-url') ? document.getElementById('cb-new-url').value : '',
    }),
  }).then(function (d) {
    if (d.error) { if (msg) msg.textContent = 'Ditolak/Gagal: ' + d.error; loadContentBank(); return; }
    document.getElementById('cb-new-title').value = '';
    document.getElementById('cb-new-hook').value = '';
    document.getElementById('cb-new-angle').value = '';
    if (document.getElementById('cb-new-source')) document.getElementById('cb-new-source').value = '';
    if (document.getElementById('cb-new-url')) document.getElementById('cb-new-url').value = '';
    if (msg) msg.textContent = '✓ Ide tersimpan (' + (d.item ? d.item.status + ' / conf: ' + d.item.confidence : 'ok') + ').';
    loadContentBank();
  });
}

function cbApprove(id) {
  api('/api/content-bank/' + encodeURIComponent(id) + '/approve', { method: 'POST' }).then(function (d) {
    if (d.error) { alert('Gagal approve ide: ' + d.error); return; }
    loadContentBank();
  });
}

function cbReject(id) {
  var reason = prompt('Alasan penolakan ide (WAJIB, mis. fakta salah / duplikat / tidak sesuai brand):', '');
  if (reason === null) return;
  if (!reason.trim()) { alert('Alasan penolakan wajib diisi.'); return; }
  api('/api/content-bank/' + encodeURIComponent(id) + '/reject', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: reason.trim() }),
  }).then(function (d) {
    if (d.error) { alert('Gagal: ' + d.error); return; }
    loadContentBank();
  });
}

function loadTokenHealth(live) {
  var box = document.getElementById('tokenHealthBox');
  if (!box) return;
  box.innerHTML = '<p class="muted">' + (live ? 'Sedang menguji live token YT & FB Page…' : 'memuat status kesehatan token…') + '</p>';
  api('/api/settings/token-health' + (live ? '?live=1' : '')).then(function (d) {
    if (d.error) { box.innerHTML = '<p class="bad">' + esc(d.error) + '</p>'; return; }
    var rows = (d.items || []).map(function (it) {
      var bCls = it.status === 'ok' ? 'b-posted' : (it.status === 'warning' || it.status === 'unknown_age' ? 'b-pending_approval' : 'b-failed');
      var reauthBtn = '';
      if (it.platform === 'youtube' && isAdminMe()) {
        reauthBtn = '<button class="ghost" onclick="openQuickYtReauth(\'' + esc(it.id) + '\')">🔑 Re-auth 1-Klik</button>';
      } else if (it.platform === 'blogger' && isAdminMe()) {
        reauthBtn = '<button class="ghost" onclick="openQuickBloggerReauth(\'' + esc(it.id) + '\')">🔑 Re-auth Blogger</button>';
      }
      var extraMeta = it.blog_id ? (' · Blog ID: <code>' + esc(it.blog_id) + '</code>') : '';
      return '<tr><td><b>' + esc(it.name) + '</b><br><span class="muted"><code>' + esc(it.env_token_key) + '</code>' + extraMeta + '</span></td>' +
        '<td><span class="badge ' + bCls + '">' + esc(it.status) + '</span></td>' +
        '<td>' + esc(it.message) + (it.token_updated_at ? ('<div class="muted" style="font-size:11px">Update terakhir: ' + esc(fmtWib(it.token_updated_at)) + '</div>') : '') + '</td>' +
        '<td>' + reauthBtn + '</td></tr>';
    }).join('');
    var testNote = '<div class="muted" style="margin-top:8px;font-size:12px">⚠️ <b>Catatan Google OAuth Testing Mode:</b> Selama OAuth Consent Screen di Google Cloud Console berstatus <i>Testing</i>, refresh token YouTube &amp; Blogger kedaluwarsa tiap <b>7 hari</b> (KontenHub memberi peringatan 2 hari sebelumnya). Jika app di-<b>Publish</b> / diverifikasi di GCP Console, refresh token menjadi tahan lama tanpa perlu re-auth mingguan.</div>';
    var drv = d.drive_fallback || {};
    var drvHtml = '<div class="note" style="margin-top:10px"><b>☁️ Google Drive Fallback:</b> ' +
      (drv.ready
        ? '<span class="ok">● Siap</span> (' + esc(drv.entries_count) + ' entri di <code>' + esc(drv.manifest_path) + '</code>)'
        : '<span class="bad">● Belum lengkap</span> — kurang: ' + esc((drv.missing || []).join('; '))) +
      '</div>';
    box.innerHTML = '<div class="tbl-wrap"><table><tr><th>Destinasi</th><th>Status</th><th>Detail</th><th>Aksi</th></tr>' + rows + '</table></div>' + testNote + drvHtml;
  }).catch(function (e) { box.innerHTML = '<p class="bad">Gagal: ' + esc(e && e.message || e) + '</p>'; });
}

function openQuickBloggerReauth(destId) {
  var box = document.getElementById('tokenHealthOauthBox');
  if (!box) return;
  box.innerHTML = '<p class="muted">membuat URL OAuth Google Blogger untuk ' + esc(destId) + '…</p>';
  api('/api/blogger/auth-url?channel=' + encodeURIComponent(destId)).then(function (d) {
    if (d.error) { box.innerHTML = '<p class="bad">' + esc(d.error) + '</p>'; return; }
    box.innerHTML = '<div class="note"><b>Re-auth Blogger (' + esc(destId) + ')</b><br>' +
      '1. Buka link &amp; login akun pemilik blog (<code>yogihermawan1710@gmail.com</code>): <a href="' + esc(d.url) + '" target="_blank" rel="noopener">' + esc(d.url) + '</a><br>' +
      '2. Tempel URL redirect localhost / nilai <code>code</code>:<br>' +
      '<input id="thBloggerCode" placeholder="http://localhost/?code=..."><button class="primary" onclick="submitQuickBloggerReauth(\'' + esc(destId) + '\')">Simpan Token &amp; Discover Blog</button> <span id="thBloggerMsg" class="muted"></span></div>';
  });
}

function submitQuickBloggerReauth(destId) {
  var raw = (document.getElementById('thBloggerCode').value || '').trim();
  var m = raw.match(/[?&]code=([^&]+)/);
  var code = m ? decodeURIComponent(m[1]) : raw.replace(/^code=/, '');
  if (!code) { document.getElementById('thBloggerMsg').textContent = 'tempel code dulu'; return; }
  api('/api/blogger/auth-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: destId, code: code }),
  }).then(function (d) {
    document.getElementById('thBloggerMsg').textContent = d.ok
      ? ('Token baru tersimpan ✓' + (d.blog_id ? (' · Blog ID: ' + d.blog_id) : ''))
      : ('Gagal: ' + (d.error || ''));
    if (d.ok) { loadTokenHealth(false); loadDestinations(); }
  });
}

function openQuickYtReauth(destId) {
  var box = document.getElementById('tokenHealthOauthBox');
  if (!box) return;
  box.innerHTML = '<p class="muted">membuat URL OAuth Google untuk ' + esc(destId) + '…</p>';
  api('/api/analytics/yt-auth-url?channel=' + encodeURIComponent(destId)).then(function (d) {
    if (d.error) { box.innerHTML = '<p class="bad">' + esc(d.error) + '</p>'; return; }
    box.innerHTML = '<div class="note"><b>Re-auth YouTube (' + esc(destId) + ')</b><br>' +
      '1. Buka link: <a href="' + esc(d.url) + '" target="_blank" rel="noopener">' + esc(d.url) + '</a><br>' +
      '2. Tempel URL redirect localhost / nilai <code>code</code>:<br>' +
      '<input id="thOauthCode" placeholder="http://localhost/?code=..."><button class="primary" onclick="submitQuickYtReauth(\'' + esc(destId) + '\')">Simpan Token Baru</button> <span id="thOauthMsg" class="muted"></span></div>';
  });
}

function submitQuickYtReauth(destId) {
  var raw = (document.getElementById('thOauthCode').value || '').trim();
  var m = raw.match(/[?&]code=([^&]+)/);
  var code = m ? decodeURIComponent(m[1]) : raw.replace(/^code=/, '');
  if (!code) { document.getElementById('thOauthMsg').textContent = 'tempel code dulu'; return; }
  api('/api/analytics/yt-auth-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: destId, code: code }),
  }).then(function (d) {
    document.getElementById('thOauthMsg').textContent = d.ok ? 'Token baru tersimpan ✓' : ('Gagal: ' + (d.error || ''));
    if (d.ok) loadTokenHealth(false);
  });
}

function cbToTask(id) {
  var activeNames = agentsCache.filter(function (a) { return !a.disabled && a.username !== 'yogi'; }).map(function (a) { return a.username; });
  var def = activeNames[0] || 'vigay';
  var to = prompt('Tugaskan ide ini ke agen (' + activeNames.join(' / ') + '):', def);
  if (!to) return;
  api('/api/content-bank/' + encodeURIComponent(id) + '/to-task', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assigned_to: to.trim().toLowerCase() }),
  }).then(function (d) {
    if (d.error) { alert('Gagal: ' + d.error); return; }
    alert('Tugas dibuat untuk @' + d.task.assigned_to + ': ' + d.task.title);
    loadContentBank();
    pollNotifications();
  });
}

function cbMarkProduced(id) {
  api('/api/content-bank/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'produced' }),
  }).then(function () { loadContentBank(); });
}

function cbDelete(id) {
  if (!confirm('Hapus ide ini dari Bank Konten?')) return;
  api('/api/content-bank/' + encodeURIComponent(id), { method: 'DELETE' }).then(function () { loadContentBank(); });
}

function loadAiScheduleSettings() {
  api('/api/settings/ai-schedule').then(function (d) {
    if (d.error) return;
    var s = d.schedule || {};
    var en = document.getElementById('ais-enabled'); if (en) en.checked = s.morning_brief_enabled !== false;
    var rs = document.getElementById('ais-research'); if (rs) rs.checked = s.include_research !== false;
    var tm = document.getElementById('ais-time'); if (tm) tm.value = s.morning_brief_time || '07:00';
    var im = document.getElementById('ais-img-model'); if (im) im.value = d.image_model || '';
    var chSel = document.getElementById('ais-channel');
    if (chSel && Array.isArray(d.channels)) {
      chSel.innerHTML = d.channels.map(function (c) { return '<option value="' + esc(c) + '">#' + esc(c) + '</option>'; }).join('');
      chSel.value = s.morning_brief_channel || 'umum';
    }
    var lastEl = document.getElementById('ais-last');
    if (lastEl) {
      lastEl.textContent = s.last_morning_brief_at
        ? ('Terakhir dikirim otomatis/manual: ' + new Date(s.last_morning_brief_at).toLocaleString('id-ID') + ' (tanggal WIB: ' + s.last_morning_brief_date + ')')
        : 'Belum pernah dikirim hari ini. Akan berjalan otomatis mulai pukul ' + (s.morning_brief_time || '07:00') + ' WIB.';
    }
  }).catch(function () {});
}

function saveAiScheduleSettings() {
  var msg = document.getElementById('ais-msg');
  if (msg) msg.textContent = 'menyimpan…';
  api('/api/settings/ai-schedule', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      morning_brief_enabled: document.getElementById('ais-enabled').checked,
      include_research: document.getElementById('ais-research').checked,
      morning_brief_time: document.getElementById('ais-time').value || '07:00',
      morning_brief_channel: document.getElementById('ais-channel').value || 'umum',
      image_model: document.getElementById('ais-img-model').value || '',
    }),
  }).then(function (d) {
    if (d.error) { if (msg) msg.textContent = 'Gagal: ' + d.error; return; }
    if (msg) msg.textContent = '✓ Jadwal briefing disimpan (' + d.schedule.morning_brief_time + ' WIB -> #' + d.schedule.morning_brief_channel + ')';
    loadAiScheduleSettings();
  }).catch(function (e) { if (msg) msg.textContent = 'Gagal: ' + (e.message || e); });
}

function runMorningBriefNow(msgElId) {
  var msg = document.getElementById(msgElId || 'ais-msg');
  if (msg) msg.textContent = 'Otak AI sedang riset & menyusun briefing ke #umum…';
  api('/api/ai/morning-brief', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ post_to_channel: true, include_research: true }),
  }).then(function (d) {
    if (d.error) { if (msg) msg.textContent = 'Gagal: ' + d.error; return; }
    var added = d.research && d.research.saved ? d.research.saved.length : 0;
    if (msg) msg.textContent = '✓ Briefing diposting ke #' + (d.channel || 'umum') + ' (+' + added + ' ide Bank Konten).';
    loadAiScheduleSettings();
    loadContentBank();
    pollNotifications();
  }).catch(function (e) { if (msg) msg.textContent = 'Gagal: ' + (e.message || e); });
}

function loadYtQuota() {
  var box = document.getElementById('ytQuotaBox');
  if (!box) return;
  api('/api/settings/yt-quota').then(function (q) {
    if (q.error) { box.innerHTML = '<span class="bad">' + esc(q.error) + '</span>'; return; }
    var pct = Math.min(100, q.percent_used || 0);
    var barColor = pct >= 82 ? '#dc2626' : (pct >= 60 ? '#d97706' : '#16a34a');
    var ops = Object.keys(q.by_op || {}).map(function (k) { return esc(k) + ': <b>' + q.by_op[k] + '</b>'; }).join(' · ') || 'Belum ada pemakaian hari ini';
    box.innerHTML = '<div style="margin-bottom:6px"><b>' + q.used + ' / ' + q.limit + ' unit</b> (' + pct + '%) · Tanggal kuota PT: <code>' + esc(q.pt_date) + '</code> · Sisa anggaran pre-upload aman: <b>' + q.preupload_budget_left + ' unit</b></div>' +
      '<div style="height:10px;background:#e5e7eb;border-radius:99px;overflow:hidden;margin-bottom:6px"><div style="height:100%;width:' + pct + '%;background:' + barColor + '"></div></div>' +
      '<div class="muted" style="font-size:12px">Rincian: ' + ops + '</div>' +
      '<div class="muted" style="font-size:11px;margin-top:4px">' + esc(q.reset_note || '') + '</div>';
  }).catch(function (e) { box.textContent = 'Gagal memuat kuota YT: ' + (e.message || e); });
}

// ---- YouTube Outlier & Small-Channel Breakout Research ----
var ytOutlierCache = [];
var ytOutlierLastMeta = null;
var ytOutlierSuggestTimer = null;
var ytOutlierAiCache = {}; // idx -> ideas[]

function onYtOutlierSortChange() {
  if (ytOutlierCache.length) runYtOutlierSearch(false);
}

function onYtOutlierTargetChange() {
  var tSel = document.getElementById('yto-target');
  var aSel = document.getElementById('yto-assignee');
  if (!tSel || !aSel) return;
  var dest = destinationsCache.find(function (d) { return d.id === tSel.value; });
  var owner = (dest && dest.owner_agent) ? dest.owner_agent : 'vigay';
  if (Array.prototype.some.call(aSel.options, function (o) { return o.value === owner; })) {
    aSel.value = owner;
  }
}

function onYtOutlierQueryInput() {
  if (ytOutlierSuggestTimer) clearTimeout(ytOutlierSuggestTimer);
  var q = (document.getElementById('yto-query') ? document.getElementById('yto-query').value : '').trim();
  if (q.length < 2) {
    var box = document.getElementById('yto-suggest-box');
    if (box) { box.innerHTML = ''; box.classList.add('hidden'); }
    return;
  }
  ytOutlierSuggestTimer = setTimeout(fetchYtOutlierSuggestions, 380);
}

function fetchYtOutlierSuggestions() {
  var q = (document.getElementById('yto-query') ? document.getElementById('yto-query').value : '').trim();
  var box = document.getElementById('yto-suggest-box');
  if (!box) return;
  if (!q) { box.innerHTML = ''; box.classList.add('hidden'); return; }
  var reg = document.getElementById('yto-region') ? document.getElementById('yto-region').value : 'ID';
  var hl = reg === 'US' ? 'en' : (reg === 'ID' ? 'id' : '');
  api('/api/yt/suggest?q=' + encodeURIComponent(q) + '&gl=' + encodeURIComponent(reg) + '&hl=' + encodeURIComponent(hl))
    .then(function (d) {
      var list = (d && d.suggestions) || [];
      if (!list.length) {
        box.innerHTML = '<span class="muted" style="font-size:12px">Tidak ada saran pencarian YouTube untuk kata kunci ini.</span>';
        box.classList.remove('hidden');
        return;
      }
      box.innerHTML = '<span class="muted" style="font-size:12px;align-self:center">Saran YouTube:</span>' +
        list.map(function (s, i) {
          return '<button type="button" class="chat-chip" onclick="pickYtOutlierSuggestion(' + i + ')" data-sug="' + esc(s) + '">' + esc(s) + '</button>';
        }).join('');
      box.classList.remove('hidden');
    }).catch(function () {});
}

function pickYtOutlierSuggestion(idx) {
  var box = document.getElementById('yto-suggest-box');
  if (!box) return;
  var btns = box.querySelectorAll('button[data-sug]');
  var btn = btns[idx];
  if (!btn) return;
  var val = btn.getAttribute('data-sug') || '';
  var inp = document.getElementById('yto-query');
  if (inp) inp.value = val;
  runYtOutlierSearch(false);
}

function fmtCompactNum(n) {
  var v = Number(n) || 0;
  if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(v);
}

function runYtOutlierSearch(forceRefresh) {
  var q = (document.getElementById('yto-query') ? document.getElementById('yto-query').value : '').trim();
  var st = document.getElementById('yto-status');
  var box = document.getElementById('yto-results');
  if (!q) {
    if (st) st.textContent = 'Masukkan kata kunci niche terlebih dahulu.';
    return;
  }
  var pages = parseInt(document.getElementById('yto-pages') ? document.getElementById('yto-pages').value : '1', 10) || 1;
  var payload = {
    query: q,
    duration: document.getElementById('yto-duration').value,
    upload_date: document.getElementById('yto-upload-date').value,
    order: document.getElementById('yto-order').value,
    sort_by: document.getElementById('yto-sort').value,
    max_subs: parseInt(document.getElementById('yto-max-subs').value || '0', 10) || 0,
    min_views: parseInt(document.getElementById('yto-min-views').value || '0', 10) || 0,
    region: document.getElementById('yto-region').value || '',
    pages: pages,
    refresh: !!forceRefresh,
  };
  if (st) st.textContent = 'Mencari video outlier di YouTube Data API v3 (' + pages + ' halaman)…';
  if (box) box.innerHTML = '<div class="muted">Memindai hingga ' + (pages * 50) + ' video &amp; memeriksa jumlah subscriber channel…</div>';
  ytOutlierAiCache = {};

  api('/api/yt/outlier-search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(function (d) {
    if (d.error) {
      if (st) st.innerHTML = '<span class="bad">Gagal: ' + esc(d.error) + '</span>';
      if (box) box.innerHTML = '';
      return;
    }
    ytOutlierLastMeta = d;
    var exactItems = d.items || [];
    var nearItems = d.near_matches || [];
    ytOutlierCache = exactItems.length ? exactItems : nearItems;
    var quotaTxt = d.cached ? '⚡ Dari cache (0 unit)' : ('📡 Live API (' + (d.quota_cost || 102) + ' unit · ' + (d.pages_fetched || 1) + ' hal)');
    if (st) {
      st.innerHTML = 'Ditemukan <b>' + d.matched_count + '</b> video breakout dari <b>' + d.total_scanned +
        '</b> video dipindai · ' + quotaTxt + ' · Sub &le; ' + (d.filters.max_subs || 'bebas') +
        ' · Views &ge; ' + fmtCompactNum(d.filters.min_views) +
        (d.smallest_subs_scanned != null ? (' · Channel terkecil: <b>' + d.smallest_subs_scanned.toLocaleString('id-ID') + ' subs</b>') : '');
    }
    renderYtOutlierResults();
  }).catch(function (e) {
    if (st) st.innerHTML = '<span class="bad">Error: ' + esc(e.message || e) + '</span>';
    if (box) box.innerHTML = '';
  });
}

function ytOutlierQuickFilter(maxSubs, pagesOverride) {
  var subInp = document.getElementById('yto-max-subs');
  if (subInp && maxSubs !== null && maxSubs !== undefined) subInp.value = String(maxSubs);
  var pSel = document.getElementById('yto-pages');
  if (pSel && pagesOverride) pSel.value = String(pagesOverride);
  runYtOutlierSearch(false);
}

function renderYtOutlierResults() {
  var box = document.getElementById('yto-results');
  if (!box) return;
  var meta = ytOutlierLastMeta || {};
  var isNearMode = (meta.matched_count === 0) && ytOutlierCache.length > 0;
  var bannerHtml = '';
  if (meta.matched_count === 0) {
    var smallestTxt = meta.smallest_subs_scanned != null
      ? ('Channel terkecil di <b>' + (meta.total_scanned || 0) + '</b> video ini memiliki <b>' + meta.smallest_subs_scanned.toLocaleString('id-ID') + ' subs</b> (tidak ada yang &le; ' + ((meta.filters && meta.filters.max_subs) || 0).toLocaleString('id-ID') + ' subs).')
      : 'Tidak ada channel kecil yang cocok dengan filter durasi/views saat ini.';
    var nextCap = (meta.smallest_subs_scanned && meta.smallest_subs_scanned > 5000) ? Math.ceil(meta.smallest_subs_scanned / 1000) * 1000 : 5000;
    bannerHtml = '<div class="note" style="margin-bottom:10px">' +
      '<div>' + smallestTxt + '</div>' +
      '<div class="row" style="margin-top:8px;gap:6px;flex-wrap:wrap">' +
        '<button type="button" class="primary" onclick="ytOutlierQuickFilter(' + nextCap + ', null)">⬆️ Naikkan ke &le; ' + nextCap.toLocaleString('id-ID') + ' subs (0 kuota)</button>' +
        '<button type="button" class="ghost" onclick="ytOutlierQuickFilter(0, null)">👁 Tampilkan Semua ' + (meta.total_scanned || 0) + ' Video (0 kuota)</button>' +
        ((meta.pages_fetched || 1) < 3 ? '<button type="button" class="ghost" onclick="ytOutlierQuickFilter(null, 3)">🔍 Deep Scan 150 Video (3 hal)</button>' : '') +
      '</div>' +
      (isNearMode ? '<div class="muted" style="margin-top:6px;font-size:12px">Di bawah ini langsung ditampilkan <b>' + ytOutlierCache.length + ' kandidat channel terkecil terdekat</b> dari hasil scan ini:</div>' : '') +
    '</div>';
  }
  if (!ytOutlierCache.length) {
    box.innerHTML = bannerHtml || '<div class="note">Tidak ada video yang cocok dengan filter saat ini.</div>';
    return;
  }
  box.innerHTML = bannerHtml + ytOutlierCache.map(function (v, idx) {
    var subLbl = v.hidden_subs ? 'Sub tersembunyi' : (fmtCompactNum(v.subscribers) + ' subs');
    var ratioBadge = v.outlier_ratio != null
      ? '<span class="badge ' + (v.outlier_ratio >= 10 ? 'b-posted' : 'b-queued') + '">🔥 ' + esc(v.outlier_ratio) + 'x Breakout</span>'
      : '';
    var pubWib = v.published_at_wib ? String(v.published_at_wib).slice(0, 10) : '-';
    return '<div class="card" style="padding:12px;margin-bottom:10px">' +
      '<div class="row" style="align-items:flex-start;gap:12px;flex-wrap:wrap">' +
        (v.thumbnail ? '<a href="' + esc(v.url) + '" target="_blank" rel="noopener"><img src="' + esc(v.thumbnail) + '" alt="thumb" style="width:168px;max-width:100%;border-radius:8px;display:block"></a>' : '') +
        '<div style="flex:1;min-width:220px">' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:4px">' +
            '<span class="badge b-draft">' + esc(v.duration_label) + '</span>' +
            '<span class="badge b-posted">👁 ' + esc(fmtCompactNum(v.views)) + ' views</span>' +
            '<span class="badge b-pending">👤 ' + esc(subLbl) + '</span>' +
            ratioBadge +
          '</div>' +
          '<a href="' + esc(v.url) + '" target="_blank" rel="noopener" style="font-weight:700;font-size:15px;color:var(--text);text-decoration:none">' + esc(v.title) + '</a>' +
          '<div class="muted" style="font-size:12px;margin-top:4px">' +
            'Channel: <a href="' + esc(v.channel_url || v.url) + '" target="_blank" rel="noopener">' + esc(v.channel_title) + '</a>' +
            (v.channel_handle ? ' (' + esc(v.channel_handle) + ')' : '') +
            ' · Upload: ' + esc(pubWib) + ' · Likes: ' + esc(fmtCompactNum(v.likes)) +
          '</div>' +
          '<div class="row" style="margin-top:8px;gap:6px;flex-wrap:wrap">' +
            '<button type="button" class="primary" onclick="saveYtOutlierToBank(' + idx + ')">💡 Simpan ke Bank Konten</button>' +
            '<button type="button" class="ghost" onclick="sendYtOutlierToTask(' + idx + ')">📋 Kirim Tugas Agen</button>' +
            '<button type="button" class="ghost" onclick="adaptYtOutlierWithAi(' + idx + ')">✨ 3 Ide Adaptasi AI</button>' +
          '</div>' +
          '<div id="yto-item-msg-' + idx + '" class="muted" style="font-size:12px;margin-top:6px"></div>' +
          '<div id="yto-ai-box-' + idx + '" style="margin-top:8px"></div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }).join('');
}

function saveYtOutlierToBank(idx) {
  var v = ytOutlierCache[idx];
  if (!v) return;
  var target = document.getElementById('yto-target') ? document.getElementById('yto-target').value : 'yt-moodbyte';
  var msg = document.getElementById('yto-item-msg-' + idx);
  if (msg) msg.textContent = 'Menyimpan ke Bank Konten (' + target + ')…';
  api('/api/yt/outlier-to-bank', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: target, video: v }),
  }).then(function (d) {
    if (d.error) { if (msg) msg.innerHTML = '<span class="bad">' + esc(d.error) + '</span>'; return; }
    if (msg) msg.innerHTML = '<span class="ok">✓ Tersimpan di Bank Konten [' + esc(target) + '] (ID: ' + esc(d.item.id) + ')</span>';
    loadContentBank();
  }).catch(function (e) { if (msg) msg.textContent = 'Gagal: ' + (e.message || e); });
}

function sendYtOutlierToTask(idx) {
  var v = ytOutlierCache[idx];
  if (!v) return;
  var target = document.getElementById('yto-target') ? document.getElementById('yto-target').value : 'yt-moodbyte';
  var assignee = document.getElementById('yto-assignee') ? document.getElementById('yto-assignee').value : 'vigay';
  var msg = document.getElementById('yto-item-msg-' + idx);
  if (msg) msg.textContent = 'Membuat tugas untuk agen ' + assignee + '…';
  api('/api/yt/outlier-to-task', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: target, assigned_to: assignee, video: v }),
  }).then(function (d) {
    if (d.error) { if (msg) msg.innerHTML = '<span class="bad">' + esc(d.error) + '</span>'; return; }
    if (msg) msg.innerHTML = '<span class="ok">✓ Tugas dibuat untuk <b>' + esc(d.task.assigned_to) + '</b> (ID: ' + esc(d.task.id) + ')</span>';
    pollNotifications();
  }).catch(function (e) { if (msg) msg.textContent = 'Gagal: ' + (e.message || e); });
}

function adaptYtOutlierWithAi(idx) {
  var v = ytOutlierCache[idx];
  if (!v) return;
  var target = document.getElementById('yto-target') ? document.getElementById('yto-target').value : 'yt-moodbyte';
  var aiBox = document.getElementById('yto-ai-box-' + idx);
  if (aiBox) aiBox.innerHTML = '<div class="muted">Otak AI sedang meramu 3 ide adaptasi orisinal sesuai rule ' + esc(target) + '…</div>';
  api('/api/yt/outlier-ai-adapt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: target, video: v }),
  }).then(function (d) {
    if (d.error) { if (aiBox) aiBox.innerHTML = '<div class="bad">Gagal AI: ' + esc(d.error) + '</div>'; return; }
    var ideas = d.ideas || [];
    ytOutlierAiCache[idx] = ideas;
    if (aiBox) {
      aiBox.innerHTML = '<div class="note" style="margin:0">' +
        '<b>✨ 3 Ide Adaptasi Orisinal untuk ' + esc(d.target) + '</b> <span class="muted">(' + esc(d.model || 'AI') + ')</span>' +
        ideas.map(function (it, j) {
          return '<div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border)">' +
            '<b>' + (j + 1) + '. ' + esc(it.title) + '</b>' +
            '<div style="font-size:12px"><b>Hook:</b> ' + esc(it.hook) + '</div>' +
            '<div class="muted" style="font-size:12px">' + esc(it.angle) + '</div>' +
            '<button type="button" class="ghost" style="margin-top:4px" onclick="saveAiAdaptedOutlier(' + idx + ',' + j + ')">💡 Simpan Ide #' + (j + 1) + ' ke Bank Konten</button>' +
          '</div>';
        }).join('') +
      '</div>';
    }
  }).catch(function (e) { if (aiBox) aiBox.innerHTML = '<div class="bad">Gagal: ' + esc(e.message || e) + '</div>'; });
}

function saveAiAdaptedOutlier(videoIdx, ideaIdx) {
  var v = ytOutlierCache[videoIdx];
  var list = ytOutlierAiCache[videoIdx] || [];
  var it = list[ideaIdx];
  if (!v || !it) return;
  var msg = document.getElementById('yto-item-msg-' + videoIdx);
  if (msg) msg.textContent = 'Menyimpan ide adaptasi #' + (ideaIdx + 1) + ' ke Bank Konten…';
  api('/api/yt/outlier-to-bank', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: it.target,
      title: it.title,
      hook: it.hook,
      angle: it.angle,
      video: v,
    }),
  }).then(function (d) {
    if (d.error) { if (msg) msg.innerHTML = '<span class="bad">' + esc(d.error) + '</span>'; return; }
    if (msg) msg.innerHTML = '<span class="ok">✓ Ide adaptasi #' + (ideaIdx + 1) + ' tersimpan di Bank Konten (ID: ' + esc(d.item.id) + ')</span>';
    loadContentBank();
  }).catch(function (e) { if (msg) msg.textContent = 'Gagal: ' + (e.message || e); });
}

// ---- Clock & Bootstrap ----
function tick() {
  document.getElementById('clock').textContent = fmtWib(new Date().toISOString());
}
setInterval(tick, 1000);
tick();

api('/api/auth/me').then(function (d) {
  hideBoot();
  if (d.user) {
    meUser = d.user;
    mePerms = { full_access: !!d.full_access, can_approve: !!d.can_approve, allow_self_approve: !!d.allow_self_approve };
    enterApp();
  }
  else { document.getElementById('loginView').classList.remove('hidden'); }
}).catch(function (e) {
  hideBoot();
  document.getElementById('loginView').classList.remove('hidden');
  document.getElementById('lmsg').textContent = 'Tidak bisa hubungi server: ' + (e && e.message || e);
});
