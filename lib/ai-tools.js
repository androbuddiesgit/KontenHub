// AI Co-Manager Tools: Content Research (Google Trends + Analytics), Daily Morning Brief,
// AI Copy/Description/Hashtag Generator (Job & Task), and Hybrid Thumbnail Generator (ffmpeg + OmniRoute Image)
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const {
  ANALYTICS_CACHE, THUMBNAILS_DIR, CFG,
  getOmniBase, getOmniKey, fetchWithTimeout, todayWibStr,
} = require('./config');
const { USERS } = require('./auth');
const {
  listJobs, listTasks, listNasVideos, resolveVideo, readVideoMeta,
  readKnowledge, listDestinations, getDestinationRule,
  readAgentsRaw, listContentBank, addContentBankItems,
  getAiScheduleConfig, saveAiScheduleConfig,
  addDiscussion, getDiscussionChannels, logActivity,
} = require('./store');
const { getNextSlots } = require('./schedule');
const {
  callOmniChat, notifyTelegramAsync, triggerAgentWebhookAsync,
} = require('./integrations');
const {
  fetchPersibLiveFacts, evaluateContentIdea,
} = require('./content-gate');

function parseJsonLoose(raw) {
  const s = String(raw || '').trim();
  const cleaned = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try { return JSON.parse(cleaned); } catch (e) {}
  const mObj = cleaned.match(/\{[\s\S]*\}/);
  if (mObj) {
    try { return JSON.parse(mObj[0]); } catch (e) {}
  }
  const mArr = cleaned.match(/\[[\s\S]*\]/);
  if (mArr) {
    try { return JSON.parse(mArr[0]); } catch (e) {}
  }
  return null;
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

// Tarik sinyal tren nyata dari Google Trends RSS (gratis, tanpa API key)
async function fetchGoogleTrends(geo, limit) {
  const g = String(geo || 'ID').toUpperCase();
  const max = Math.max(1, Math.min(20, parseInt(limit || '10', 10)));
  try {
    const r = await fetchWithTimeout('https://trends.google.com/trending/rss?geo=' + encodeURIComponent(g), {
      headers: { 'User-Agent': 'KontenHub/1.0' },
    }, 8000);
    if (!r.ok) return [];
    const xml = await r.text();
    const out = [];
    const reItem = /<item>([\s\S]*?)<\/item>/gi;
    let m;
    while ((m = reItem.exec(xml)) !== null && out.length < max) {
      const block = m[1];
      const tMatch = /<title>([\s\S]*?)<\/title>/i.exec(block);
      const trMatch = /<ht:approx_traffic>([\s\S]*?)<\/ht:approx_traffic>/i.exec(block);
      const title = tMatch ? decodeXmlEntities(tMatch[1]) : '';
      if (!title) continue;
      out.push({
        title,
        traffic: trMatch ? decodeXmlEntities(trMatch[1]) : '',
        geo: g,
      });
    }
    return out;
  } catch (e) {
    return [];
  }
}

function readAnalyticsSummary() {
  try {
    const c = JSON.parse(fs.readFileSync(ANALYTICS_CACHE, 'utf8'));
    if (!c) return { text: '', topVideos: [] };
    const top = [];
    if (Array.isArray(c.fb)) {
      for (const v of c.fb) top.push({ target: v.target || 'fb', title: v.title || v.description || '(FB)', views: v.views || 0, likes: v.likes || 0, comments: v.comments || 0 });
    }
    if (Array.isArray(c.yt)) {
      for (const v of c.yt) top.push({ target: v.target || 'yt', title: v.title || '(YT)', views: v.views || 0, likes: v.likes || 0, comments: v.comments || 0 });
    }
    top.sort((a, b) => (b.views || 0) - (a.views || 0));
    const totals = c.totals || {};
    const topStr = top.slice(0, 5).map(v => '[' + v.target + '] "' + String(v.title).slice(0, 55) + '" (' + v.views + ' views, ' + v.likes + ' likes)').join('; ');
    return {
      text: 'Analitik cache: FB views=' + (totals.fb_views || 0) + ', YT views=' + (totals.yt_views || 0) + ', total_posted=' + (totals.posted || 0) + (topStr ? '\nTop konten ramai internal: ' + topStr : ''),
      topVideos: top.slice(0, 8),
    };
  } catch (e) {
    return { text: '', topVideos: [] };
  }
}

// Ringkasan konteks lengkap & dinamis (destinasi, agen + izin approval, video NAS, antrean, analitik, bank konten)
function buildRichHubContext() {
  const vids = listNasVideos();
  const vMeta = readVideoMeta();
  const jobs = listJobs();
  const tasks = listTasks();
  const dests = listDestinations(false);
  const agentsMap = readAgentsRaw();
  const bankIdeas = listContentBank({ status: 'idea' });

  const postedFiles = new Set(jobs.filter(j => j.status === 'posted').map(j => j.file));
  const unpostedVideos = vids.filter(v => !postedFiles.has(v.path));
  const readyUnposted = unpostedVideos.filter(v => vMeta[v.path] && vMeta[v.path].status === 'ready');
  const jobCounts = {};
  for (const j of jobs) jobCounts[j.status] = (jobCounts[j.status] || 0) + 1;
  const openTasks = tasks.filter(t => ['open', 'claimed', 'in_progress', 'blocked'].includes(t.status));

  const destLines = dests.map(d => {
    const nextSlot = getNextSlots(d.id, 3).next_free_slot;
    return '- ' + d.id + ' (' + d.name + ', ' + d.platform + ', bahasa=' + (d.language || 'en') + ', PIC=' + (d.owner_agent || '-') + ', cadence=' + (d.cadence || '-') + ', slot_berikut=' + (nextSlot ? nextSlot.label : '-') + ', audiens=' + (d.audience || '-') + ')';
  }).join('\n');

  const teamLines = Object.keys(USERS).filter(u => !(USERS[u] && USERS[u].disabled)).map(u => {
    const p = agentsMap[u] || { username: u, role: 'agent' };
    const perms = p.full_access ? 'FULL-ACCESS-ADMIN' : (p.can_approve ? (p.allow_self_approve ? 'full-approver' : 'approver-konten-lain') : 'kontributor');
    return '@' + u + ' (' + (p.display_name || u) + ', role=' + (p.role || 'agent') + ', izin=' + perms + (p.description ? ', fokus=' + p.description : '') + ')';
  }).join('; ');

  const pendingOrFail = jobs.filter(j => j.status === 'failed' || j.status === 'pending_approval').slice(0, 6)
    .map(j => j.id + '(' + j.status + ':' + j.target + ':by=' + (j.created_by || '-') + ':' + (j.title || j.file) + ')').join('; ');

  const an = readAnalyticsSummary();
  const bankHint = bankIdeas.slice(0, 5).map(i => '[' + i.target + '] ' + i.title).join('; ');

  return [
    'Tim aktif: ' + (teamLines || '-'),
    'Destinasi aktif (' + dests.length + '):\n' + (destLines || '-'),
    'Video NAS: total=' + vids.length + ', belum_terposting=' + unpostedVideos.length + ', ditandai_siap=' + readyUnposted.length,
    'Job per status: ' + JSON.stringify(jobCounts),
    'Job gagal / menunggu approval: ' + (pendingOrFail || 'tidak ada'),
    'Tugas aktif (' + openTasks.length + '): ' + (openTasks.slice(0, 8).map(t => t.assigned_to + ':' + t.status + ':' + t.title).join('; ') || 'tidak ada'),
    an.text,
    bankHint ? ('Ide Bank Konten terbaru (' + bankIdeas.length + ' ide): ' + bankHint) : '',
  ].filter(Boolean).join('\n');
}

// Riset konten ramai (Google Trends + Live Persib I.League/News + Analitik + 7 Gerbang Kualitas) -> Bank Konten
async function runContentResearch(actor, opts) {
  opts = opts || {};
  const k = readKnowledge();
  const allDests = listDestinations(false);
  const targetDests = opts.target
    ? allDests.filter(d => d.id === opts.target)
    : allDests;
  if (!targetDests.length) throw new Error('tidak ada destinasi aktif untuk diriset');

  const today = todayWibStr();
  const langs = new Set(targetDests.map(d => (d.language || 'en').toLowerCase()));
  const needsPersib = targetDests.some(d => d.id === 'yt-askhila' || /askhila|persib/i.test(d.id + ' ' + d.name));
  const [trendsId, trendsUs, persibFacts] = await Promise.all([
    langs.has('id') ? fetchGoogleTrends('ID', 10) : Promise.resolve([]),
    langs.has('en') ? fetchGoogleTrends('US', 10) : Promise.resolve([]),
    opts.persibFacts !== undefined ? Promise.resolve(opts.persibFacts) : (needsPersib ? fetchPersibLiveFacts() : Promise.resolve(null)),
  ]);
  const an = readAnalyticsSummary();
  const count = Math.max(2, Math.min(8, parseInt(opts.count || String(Math.max(3, targetDests.length * 2)), 10)));

  const existingBank = listContentBank({ status: 'all' });
  const existingJobs = listJobs();
  const rejectedRecent = existingBank.filter(i => i.status === 'rejected').slice(0, 15);
  const rejectedText = rejectedRecent.length
    ? rejectedRecent.map(r => '- [' + r.target + '] "' + r.title + '" (alasan ditolak: ' + (r.reject_reason || 'tidak sesuai') + ')').join('\n')
    : '(belum ada)';

  const destSpec = targetDests.map(d => (
    '- target="' + d.id + '" | Nama: ' + d.name + ' (' + d.platform + ') | Bahasa WAJIB: ' + (d.language === 'id' ? 'Bahasa Indonesia' : 'ENGLISH ONLY') +
    ' | Format: ' + (d.format || '-') + ' | Audiens: ' + (d.audience || '-') + ' | Aturan: ' + (d.title_rules || '-') + ' | Catatan: ' + (d.notes || '-')
  )).join('\n');

  const trendsText = [
    trendsId.length ? 'Google Trends Indonesia (' + today + ', https://trends.google.com/trending/rss?geo=ID): ' + trendsId.map(t => t.title + (t.traffic ? ' (' + t.traffic + ')' : '')).join(', ') : '',
    trendsUs.length ? 'Google Trends US/Global (' + today + ', https://trends.google.com/trending/rss?geo=US): ' + trendsUs.map(t => t.title + (t.traffic ? ' (' + t.traffic + ')' : '')).join(', ') : '',
  ].filter(Boolean).join('\n');

  let persibText = '';
  if (persibFacts) {
    const lines = ['DATA LIVE PERSIB BANDUNG (tanggal data: ' + (persibFacts.data_date || today) + ') — WAJIB pakai angka ini, DILARANG mengarang:'];
    if (persibFacts.standings) {
      const s = persibFacts.standings;
      lines.push('- Klasemen resmi ' + s.source_name + ' (' + s.source_url + '): Peringkat #' + s.rank + ', Poin=' + s.points +
        (s.played != null ? (', Laga=' + s.played + ' (M:' + s.wins + ' S:' + s.draws + ' K:' + s.losses + ', SG:' + s.gd + '), Form=' + (s.form || '-')) : '') +
        ', Total tim=' + s.total_teams + ' (putaran kedua baru mulai pekan ke-' + s.second_half_start + ')' +
        (s.next_match ? (', Jadwal berikut: ' + s.next_match) : ''));
    } else {
      lines.push('- Klasemen live tidak tersedia saat ini — JANGAN membuat klaim angka klasemen/poin/putaran.');
    }
    if (persibFacts.news && persibFacts.news.length) {
      lines.push('- Berita Persib terbaru (7 hari terakhir):');
      for (const n of persibFacts.news.slice(0, 5)) {
        lines.push('  * [' + n.date + '] ' + n.title + ' (' + n.source + ' | ' + n.url + ')');
      }
    }
    persibText = lines.join('\n');
  }

  const sys = 'Kamu adalah Otak AI Riset Konten KontenHub yang KETAT soal akurasi fakta & kesesuaian brand. ' +
    'ATURAN WAJIB:\n' +
    '1. DILARANG mengarang angka klasemen, skor, rekor, atau fase musim (mis. "puncak klasemen" atau "putaran kedua") yang bertentangan dengan DATA LIVE.\n' +
    '2. Nama kompetisi resmi: "AFC Champions League Two" (ACL Two) untuk Asia, "BRI Super League" untuk liga domestik.\n' +
    '3. Askhila Media (yt-askhila): Bahasa Indonesia, fokus analisis & info Persib Bandung (maskot blob). DILARANG menyebut dangdut/koplo.\n' +
    '4. MoodByte (yt-moodbyte / fb-moodbyte): ENGLISH ONLY, tema motivasi platformer retro visual + SFX tanpa voice/dialog.\n' +
    '5. DILARANG kata clickbait generik ("Bikin Emosi", "Auto Nangis", "Gak Nyangka", "Wajib Nonton", "Viral Parah", dll.).\n' +
    '6. Sumber tren WAJIB spesifik + bertanggal (contoh: "I.League BRI Super League" / "detikSport" / "Google Trends US: <topik>"), DILARANG menulis sumber generik seperti "tren pencarian tinggi" atau "pola performa tinggi".\n' +
    '7. Hook singkat tajam (2-7 kata). Angle wajib spesifik menjelaskan bahasan dan daya tariknya (min 35 karakter).\n' +
    '8. JANGAN mengusulkan ulang ide yang mirip dengan daftar ide ditolak di bawah.\n' +
    'Jawab HANYA objek JSON valid dengan key "ideas" berupa array berisi ' + count + ' objek: ' +
    '{ "target": "<id destinasi>", "title": "<judul>", "hook": "<hook 2-7 kata>", "angle": "<konsep spesifik 1-2 kalimat>", "why_trending": "<alasan spesifik>", "source_name": "<nama sumber spesifik>", "source_url": "<URL sumber jika ada>", "research_date": "' + today + '", "data_date": "' + today + '" }. ' +
    'Konteks brand: ' + k.brand + ' Aturan: ' + (k.rules || []).join(' ');

  const userMsg = 'Tanggal riset (WIB): ' + today + '\nDestinasi yang diriset:\n' + destSpec +
    (opts.topic ? ('\nFokus topik tambahan: ' + String(opts.topic)) : '') +
    (persibText ? ('\n\n' + persibText) : '') +
    '\n\nSinyal Google Trends:\n' + (trendsText || '(offline)') +
    '\n\n' + (an.text || 'Belum ada cache analitik internal.') +
    '\n\nDaftar ide yang pernah DITOLAK (JANGAN diulang):\n' + rejectedText;

  const r = await callOmniChat(actor || 'ai', [
    { role: 'system', content: sys },
    { role: 'user', content: userMsg },
  ]);
  if (!r.ok) throw new Error(r.error || 'AI riset gagal');

  const parsed = parseJsonLoose(r.text);
  const rawIdeas = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.ideas) ? parsed.ideas : []);
  const validIds = new Set(targetDests.map(d => d.id));
  const fallbackTarget = targetDests[0].id;

  const toSave = [];
  const rejectedReport = [];
  const duplicateReport = [];
  const runningBank = existingBank.slice();

  for (const item of rawIdeas) {
    if (!item || typeof item !== 'object') continue;
    const tid = validIds.has(item.target) ? item.target : fallbackTarget;
    const destRule = targetDests.find(x => x.id === tid) || targetDests[0];
    const candidate = {
      target: tid,
      title: String(item.title || '').trim(),
      hook: String(item.hook || '').trim(),
      angle: String(item.angle || '').trim(),
      why_trending: String(item.why_trending || '').trim(),
      source_name: String(item.source_name || item.source_trend || '').trim(),
      source_url: String(item.source_url || '').trim(),
      research_date: String(item.research_date || today).trim(),
      data_date: String(item.data_date || (persibFacts && persibFacts.data_date) || today).trim(),
      language: destRule.language || 'en',
    };
    if (!candidate.title) continue;

    const gate = evaluateContentIdea(candidate, {
      destRule,
      persibFacts,
      existingBank: runningBank,
      existingJobs,
    });

    if (gate.is_duplicate) {
      duplicateReport.push({ title: candidate.title, target: tid, duplicate_of: gate.duplicate_of });
      continue;
    }

    const enriched = Object.assign({}, candidate, {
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
      duplicate_of: null,
    });
    if (gate.status === 'rejected') {
      rejectedReport.push({ title: candidate.title, target: tid, reason: gate.reject_reason });
    }
    toSave.push(enriched);
    runningBank.unshift(enriched);
  }

  const saved = addContentBankItems(toSave, actor || 'ai');
  const readyCount = saved.filter(x => x.status === 'idea' && x.confidence !== 'rendah').length;
  const unverifiedCount = saved.filter(x => x.status === 'unverified').length;
  logActivity(actor || 'ai', 'ai_content_research', 'riset: ' + readyCount + ' siap, ' + unverifiedCount + ' unverified, ' + rejectedReport.length + ' ditolak, ' + duplicateReport.length + ' duplikat');
  return {
    saved,
    ready_count: readyCount,
    unverified_count: unverifiedCount,
    rejected: rejectedReport,
    duplicates: duplicateReport,
    total_generated: rawIdeas.length,
    persib_facts: persibFacts ? { data_date: persibFacts.data_date, standings: persibFacts.standings } : null,
    trends: { id: trendsId.slice(0, 6), us: trendsUs.slice(0, 6) },
    model: r.model || '',
    used_fallback: !!r.used_fallback,
  };
}

// Briefing Pagi Otomatis (atau manual) -> riset + posting ke #umum agar agen lanjut riset & eksekusi sendiri
async function runDailyMorningBrief(actor, opts) {
  opts = opts || {};
  const sched = getAiScheduleConfig();
  const k = readKnowledge();
  const targetChannel = opts.channel || sched.morning_brief_channel || 'umum';
  const channels = getDiscussionChannels();
  const finalChannel = channels.includes(targetChannel) ? targetChannel : 'umum';

  let researchResult = null;
  if (opts.include_research !== false && sched.include_research !== false) {
    try {
      researchResult = await runContentResearch(actor || 'ai', { count: 4 });
    } catch (e) {
      researchResult = { saved: [], trends: { id: [], us: [] }, error: String((e && e.message) || e) };
    }
  }

  const contextText = buildRichHubContext();
  const newIdeasText = (researchResult && researchResult.saved && researchResult.saved.length)
    ? researchResult.saved.map((it, idx) => (idx + 1) + '. [' + it.target + '] "' + it.title + '" — Hook: ' + (it.hook || '-') + ' (' + (it.why_trending || it.angle || '-') + ')').join('\n')
    : '(tidak ada ide baru ditambahkan hari ini)';
  const trendsSummary = researchResult && researchResult.trends
    ? [
        researchResult.trends.id && researchResult.trends.id.length ? 'Tren ID: ' + researchResult.trends.id.map(t => t.title).join(', ') : '',
        researchResult.trends.us && researchResult.trends.us.length ? 'Tren US: ' + researchResult.trends.us.map(t => t.title).join(', ') : '',
      ].filter(Boolean).join(' | ')
    : '';

  const activeAgents = Object.keys(USERS).filter(u => u !== 'yogi' && !(USERS[u] && USERS[u].disabled));
  const mentionHint = activeAgents.length ? ('Sebut agen terkait secara natural dengan @username (' + activeAgents.map(a => '@' + a).join(', ') + ') agar mereka lanjut riset & memutuskan eksekusinya sendiri.') : '';

  const sys = 'Kamu adalah Otak AI (Co-Manager & Analis Riset) KontenHub. ' +
    'Susun "Briefing Pagi & Sinyal Riset Konten" dalam Bahasa Indonesia yang ringkas, terstruktur, dan langsung berguna untuk tim hari ini (' + todayWibStr() + ' WIB): ' +
    '1) Ringkasan kondisi hari ini (antrean, slot kosong, video NAS siap tayang, dan job yang menunggu approval / perlu revisi), ' +
    '2) Sorotan sinyal tren & ide Bank Konten segar per destinasi (sesuai konteks & aturan bahasa tiap channel/page), ' +
    '3) Poin tindak lanjut untuk tim/agen — jangan mendikte kaku, berikan informasi & opsi agar agen bisa meriset kembali dan memutuskan sendiri. ' +
    mentionHint + ' JANGAN menulis "@ai". Konteks brand: ' + k.brand;

  const userMsg = 'Konteks lengkap KontenHub saat ini:\n' + contextText +
    (trendsSummary ? ('\n\nSinyal Google Trends hari ini:\n' + trendsSummary) : '') +
    '\n\nIde baru yang baru disimpan ke Bank Konten:\n' + newIdeasText;

  const r = await callOmniChat(actor || 'ai', [
    { role: 'system', content: sys },
    { role: 'user', content: userMsg },
  ]);
  if (!r.ok) throw new Error(r.error || 'AI morning brief gagal');

  const brief = String(r.text || '').replace(/@ai\b/gi, 'AI').trim();
  const postText = '☀️ Briefing Pagi & Riset Konten (' + todayWibStr() + ' WIB)\n\n' + brief;
  let posted = null;
  if (opts.post_to_channel !== false) {
    posted = addDiscussion({ channel: finalChannel, text: postText }, 'ai', Object.keys(USERS));
    if (posted && Array.isArray(posted.mentions)) {
      for (const targetAgent of posted.mentions.filter(m => m !== 'ai')) {
        triggerAgentWebhookAsync(targetAgent, 'morning_brief', {
          from: 'ai',
          summary: 'Briefing Pagi AI di #' + finalChannel + ': ' + brief.slice(0, 180),
          data: { post_id: posted.id, channel: finalChannel },
        });
      }
    }
  }

  if (opts.mark_scheduled !== false) {
    saveAiScheduleConfig({
      last_morning_brief_date: todayWibStr(),
      last_morning_brief_at: new Date().toISOString(),
    });
  }

  if (opts.notify_telegram !== false) {
    notifyTelegramAsync('☀️ [KontenHub] Briefing Pagi AI diposting ke #' + finalChannel + '\n\n' + brief.slice(0, 900));
  }

  logActivity(actor || 'ai', 'ai_morning_brief', '#' + finalChannel + ' (+' + (researchResult && researchResult.saved ? researchResult.saved.length : 0) + ' ide)');
  return {
    brief,
    posted,
    channel: finalChannel,
    research: researchResult,
    model: r.model || '',
    used_fallback: !!r.used_fallback,
  };
}

// AI Copy / Deskripsi / Caption / Hashtag Generator untuk Pembuatan Job, Edit Job, & Tugas sebelum post
async function generateAiCopy(actor, opts) {
  opts = opts || {};
  const k = readKnowledge();
  const targetList = Array.isArray(opts.targets) && opts.targets.length
    ? opts.targets
    : (opts.target ? [opts.target] : ['fb-moodbyte']);
  const primaryTarget = targetList[0];
  const rule = getDestinationRule(primaryTarget);
  const vMeta = opts.file ? (readVideoMeta()[opts.file] || {}) : {};
  const isId = rule.language === 'id';
  const isFb = rule.platform === 'facebook';

  const destSummary = targetList.map(t => {
    const r = getDestinationRule(t);
    return r.id + ' (' + r.name + ', ' + r.platform + ', bahasa=' + (r.language || 'en') + ', format=' + (r.format || '-') + ', CTA=' + (r.cta || '-') + ', hashtags=' + (r.hashtags || '-') + ')';
  }).join('\n');

  const sys = (isId
    ? 'Kamu adalah copywriter & Otak AI KontenHub untuk ' + rule.name + ' (' + rule.platform + '). Tulis judul, deskripsi/caption yang kuat, CTA, dan hashtag dalam BAHASA INDONESIA yang natural dan engaging.'
    : 'You are the KontenHub AI copywriter for ' + rule.name + ' (' + rule.platform + '). Write a compelling title, description/caption, CTA, and hashtags in ENGLISH ONLY (zero Indonesian words).') +
    (isFb ? ' Karena Facebook Page tidak memakai custom thumbnail video, pastikan baris pertama deskripsi (opening hook) sangat kuat agar menghentikan scroll penonton!' : '') +
    ' Jawab HANYA objek JSON valid dengan key: "title" (judul kuat maks 95 karakter), "description" (isi deskripsi/caption utama tanpa hashtag), "cta" (kalimat ajakan interaksi sesuai rule), "hashtags" (string hashtag relevan), "full_caption" (gabungan siap pakai: description + baris kosong + cta + baris kosong + hashtags), "hook_text" (3-5 kata singkat untuk thumbnail bila dibutuhkan). ' +
    'Aturan judul destinasi: ' + (rule.title_rules || '-') + '. Template: ' + (rule.caption_template || '-') + '. CTA default: ' + (rule.cta || '-') + '. Hashtag default: ' + (rule.hashtags || '-') + '. Catatan: ' + (rule.notes || '-') + '. Konteks brand: ' + k.brand;

  const baseName = opts.file ? String(opts.file).split('/').pop().replace(/\.mp4$/i, '').replace(/[-_]+/g, ' ') : '';
  const userMsg = 'Destinasi target:\n' + destSummary +
    (opts.file ? ('\nFile video NAS: ' + opts.file + ' (nama dasar: ' + baseName + ')') : '') +
    (vMeta.note ? ('\nCatatan kurasi video: ' + vMeta.note) : '') +
    (opts.title ? ('\nJudul saat ini / topik: ' + opts.title) : '') +
    (opts.brief ? ('\nBrief / instruksi agen: ' + opts.brief) : '') +
    (opts.current_caption ? ('\nDeskripsi/caption sebelumnya (untuk dirapikan/ditingkatkan):\n' + opts.current_caption) : '') +
    (opts.tone ? ('\nGaya / tone: ' + opts.tone) : '');

  const r = await callOmniChat(actor || 'ai', [
    { role: 'system', content: sys },
    { role: 'user', content: userMsg },
  ]);
  if (!r.ok) throw new Error(r.error || 'AI copy generator gagal');

  const parsed = parseJsonLoose(r.text) || {};
  const title = String(parsed.title || opts.title || baseName || '').trim().slice(0, 100);
  const description = String(parsed.description || '').trim();
  const cta = String(parsed.cta || rule.cta || '').trim();
  const hashtags = String(parsed.hashtags || rule.hashtags || '').trim();
  const fullCaption = String(parsed.full_caption || '').trim() || [description || String(r.text || '').trim(), cta, hashtags].filter(Boolean).join('\n\n');
  const hookText = String(parsed.hook_text || '').trim().slice(0, 60);

  logActivity(actor || 'ai', 'ai_copy_generated', primaryTarget + ' / ' + title.slice(0, 60));
  return {
    target: primaryTarget,
    targets: targetList,
    language: rule.language || 'en',
    title,
    description,
    cta,
    hashtags,
    full_caption: fullCaption,
    hook_text: hookText,
    model: r.model || '',
    used_fallback: !!r.used_fallback,
  };
}

// ---- Hybrid Thumbnail Composer (ffmpeg frame + drawtext & OmniRoute Image Gen) ----
function findSystemFont() {
  const candidates = [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/noto/NotoSans-Bold.ttf',
    '/usr/share/fonts/droid-nonlatin/DroidSansFallback.ttf',
    '/usr/share/fonts/droid-nonlatin/DroidSansEthiopic-Bold.ttf',
    '/usr/share/fonts/droid-nonlatin/DroidKufi-Bold.ttf',
    'C:\\Windows\\Fonts\\arialbd.ttf',
    'C:\\Windows\\Fonts\\segoeui.ttf',
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return null;
}

function runExecFile(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs || 45000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message || err).slice(0, 400)));
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function escapeDrawtext(s) {
  return String(s || '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function wrapHookLines(text, maxCharsPerLine) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) cur = w;
    else if ((cur + ' ' + w).length <= maxCharsPerLine) cur += ' ' + w;
    else {
      lines.push(cur);
      cur = w;
      if (lines.length >= 2) break;
    }
  }
  if (cur && lines.length < 2) lines.push(cur);
  return lines;
}

async function callOmniImageGen(promptText, modelOverride) {
  const key = getOmniKey();
  if (!key) throw new Error('OMNIROUTE_API_KEY belum dikonfigurasi');
  const model = modelOverride || CFG.AI_IMAGE_MODEL || 'aihorde/Flux.1-Schnell fp8 (Compact)';
  const r = await fetchWithTimeout(getOmniBase() + '/images/generations', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + key,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      prompt: String(promptText || '').slice(0, 600),
      n: 1,
      size: '1280x720',
      response_format: 'b64_json',
    }),
  }, 70000);
  const txt = await r.text();
  if (!r.ok) throw new Error('OmniRoute Image HTTP ' + r.status + ': ' + txt.slice(0, 200));
  const data = JSON.parse(txt);
  const item = (data && Array.isArray(data.data) && data.data[0]) ? data.data[0] : null;
  if (!item) throw new Error('respons gambar kosong');
  if (item.b64_json) {
    return { buffer: Buffer.from(item.b64_json, 'base64'), model };
  }
  if (item.url) {
    const imgRes = await fetchWithTimeout(item.url, {}, 30000);
    if (!imgRes.ok) throw new Error('gagal unduh hasil gambar HTTP ' + imgRes.status);
    return { buffer: Buffer.from(await imgRes.arrayBuffer()), model };
  }
  throw new Error('format gambar tidak didukung');
}

function buildOverlayFilter(hookText, channelBadge, fontPath) {
  const filters = [
    'scale=1280:720:force_original_aspect_ratio=increase',
    'crop=1280:720',
    'drawbox=x=0:y=460:w=iw:h=260:color=black@0.62:t=fill',
    'drawbox=x=0:y=0:w=iw:h=86:color=black@0.38:t=fill',
  ];
  const fontOpt = fontPath ? ('fontfile=' + escapeDrawtext(fontPath) + ':') : '';
  const badge = escapeDrawtext(String(channelBadge || '').toUpperCase().slice(0, 28));
  if (badge) {
    filters.push("drawtext=" + fontOpt + "text='" + badge + "':fontcolor=white@0.95:fontsize=30:x=48:y=28:borderw=2:bordercolor=black@0.8");
  }
  const lines = wrapHookLines(String(hookText || '').toUpperCase(), 20);
  if (lines.length === 1) {
    filters.push("drawtext=" + fontOpt + "text='" + escapeDrawtext(lines[0]) + "':fontcolor=#fde047:fontsize=76:x=(w-text_w)/2:y=545:borderw=6:bordercolor=black@0.95:shadowx=3:shadowy=4:shadowcolor=black@0.8");
  } else if (lines.length >= 2) {
    filters.push("drawtext=" + fontOpt + "text='" + escapeDrawtext(lines[0]) + "':fontcolor=white:fontsize=66:x=(w-text_w)/2:y=500:borderw=5:bordercolor=black@0.95:shadowx=3:shadowy=3:shadowcolor=black@0.8");
    filters.push("drawtext=" + fontOpt + "text='" + escapeDrawtext(lines[1]) + "':fontcolor=#fde047:fontsize=72:x=(w-text_w)/2:y=590:borderw=6:bordercolor=black@0.95:shadowx=3:shadowy=4:shadowcolor=black@0.8");
  }
  return filters.join(',');
}

async function generateAiThumbnail(actor, opts) {
  opts = opts || {};
  const target = String(opts.target || 'yt-moodbyte').trim();
  const rule = getDestinationRule(target);
  const title = String(opts.title || '').trim();
  const fileRel = String(opts.file || '').trim();
  let mode = opts.mode === 'ai_image' ? 'ai_image' : 'frame';
  let hookText = String(opts.hook_text || '').trim();
  let visualPrompt = String(opts.prompt || '').trim();

  // Langkah 1: Minta Otak AI bikin hook text (dan prompt visual jika mode ai_image)
  if (!hookText || (mode === 'ai_image' && !visualPrompt)) {
    const isId = rule.language === 'id';
    const sys = 'Kamu desainer thumbnail YouTube untuk ' + rule.name + ' (' + (rule.audience || '-') + '). ' +
      'Jawab HANYA objek JSON valid dengan key: "hook_text" (2-5 kata singkat super menarik untuk teks besar di thumbnail dalam ' + (isId ? 'Bahasa Indonesia' : 'ENGLISH') + ', tanpa emoji) ' +
      'dan "image_prompt" (prompt visual deskriptif bahasa Inggris untuk background thumbnail 16:9 yang sinematik, kontras tinggi, TANPA teks/huruf di dalam gambar).';
    const r = await callOmniChat(actor || 'ai', [
      { role: 'system', content: sys },
      { role: 'user', content: 'Judul video: ' + (title || fileRel || 'Konten baru') + '\nDestinasi: ' + rule.name + '\nFormat: ' + (rule.format || '-') },
    ]).catch(() => ({ ok: false }));
    if (r && r.ok) {
      const parsed = parseJsonLoose(r.text) || {};
      if (!hookText && parsed.hook_text) hookText = String(parsed.hook_text).trim().slice(0, 50);
      if (!visualPrompt && parsed.image_prompt) visualPrompt = String(parsed.image_prompt).trim().slice(0, 450);
    }
  }
  if (!hookText) {
    hookText = (title || (fileRel ? fileRel.split('/').pop().replace(/\.mp4$/i, '').replace(/[-_]+/g, ' ') : rule.name))
      .split(/\s+/).slice(0, 4).join(' ').slice(0, 45);
  }
  if (!visualPrompt) {
    visualPrompt = 'Cinematic high contrast YouTube thumbnail background for ' + (title || rule.name) + ', dramatic lighting, clean composition, no text, no letters, 16:9';
  }

  fs.mkdirSync(THUMBNAILS_DIR, { recursive: true });
  const outName = 'ai-thumb-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex') + '.jpg';
  const outAbs = path.join(THUMBNAILS_DIR, outName);
  const fontPath = findSystemFont();
  const vf = buildOverlayFilter(hookText, rule.name, fontPath);
  let fallbackNote = '';

  if (mode === 'ai_image') {
    let tmpRaw = null;
    try {
      const gen = await callOmniImageGen(visualPrompt, opts.image_model);
      tmpRaw = outAbs + '.raw.img';
      fs.writeFileSync(tmpRaw, gen.buffer);
      try {
        await runExecFile('ffmpeg', ['-y', '-i', tmpRaw, '-vf', vf, '-q:v', '2', outAbs], 30000);
      } catch (ffErr) {
        // Jika ffmpeg gagal/tidak ada, simpan gambar AI mentah langsung
        fs.copyFileSync(tmpRaw, outAbs);
        fallbackNote = 'Gambar AI disimpan tanpa overlay teks (' + String(ffErr.message || '').slice(0, 80) + ')';
      }
      logActivity(actor || 'ai', 'ai_thumbnail_generated', 'ai_image -> ' + outName);
      return {
        ok: true,
        thumbnail_path: 'thumbnails/' + outName,
        preview_url: '/api/thumbnails/view?path=' + encodeURIComponent('thumbnails/' + outName),
        hook_text: hookText,
        prompt: visualPrompt,
        mode_used: 'ai_image',
        model: gen.model,
        note: fallbackNote,
      };
    } catch (imgErr) {
      if (!fileRel) {
        throw new Error('Generate gambar AI gagal: ' + String(imgErr.message || imgErr));
      }
      mode = 'frame';
      fallbackNote = 'Fallback ke frame video karena AI Image gagal: ' + String(imgErr.message || imgErr).slice(0, 120);
    } finally {
      if (tmpRaw) { try { fs.unlinkSync(tmpRaw); } catch (e) {} }
    }
  }

  // Mode 'frame': ekstrak frame dari video NAS via ffmpeg
  if (!fileRel) throw new Error('pilih file video NAS terlebih dahulu untuk mode Frame Video');
  const videoAbs = resolveVideo(fileRel);
  const tsSec = Math.max(0, Number(opts.timestamp_sec != null && opts.timestamp_sec !== '' ? opts.timestamp_sec : 3) || 0);
  try {
    await runExecFile('ffmpeg', ['-y', '-ss', String(tsSec), '-i', videoAbs, '-frames:v', '1', '-vf', vf, '-q:v', '2', outAbs], 35000);
    if (!fs.existsSync(outAbs) || fs.statSync(outAbs).size < 100) {
      await runExecFile('ffmpeg', ['-y', '-ss', '0.5', '-i', videoAbs, '-frames:v', '1', '-vf', vf, '-q:v', '2', outAbs], 35000);
    }
  } catch (e) {
    // Jika drawtext gagal (mis. font tidak cocok), coba tanpa teks
    try {
      await runExecFile('ffmpeg', ['-y', '-ss', '0.5', '-i', videoAbs, '-frames:v', '1', '-vf', 'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720', '-q:v', '2', outAbs], 35000);
      fallbackNote = (fallbackNote ? fallbackNote + '; ' : '') + 'Frame video diambil tanpa overlay teks';
    } catch (e2) {
      throw new Error('Gagal membuat thumbnail dari video (pastikan ffmpeg tersedia): ' + String(e2.message || e2));
    }
  }

  if (!fs.existsSync(outAbs) || fs.statSync(outAbs).size < 100) {
    throw new Error('Thumbnail gagal dibuat (output kosong)');
  }
  logActivity(actor || 'ai', 'ai_thumbnail_generated', 'frame -> ' + outName + ' (' + fileRel + ')');
  return {
    ok: true,
    thumbnail_path: 'thumbnails/' + outName,
    preview_url: '/api/thumbnails/view?path=' + encodeURIComponent('thumbnails/' + outName),
    hook_text: hookText,
    mode_used: 'frame',
    note: fallbackNote,
  };
}

module.exports = {
  parseJsonLoose,
  fetchGoogleTrends,
  readAnalyticsSummary,
  buildRichHubContext,
  runContentResearch,
  runDailyMorningBrief,
  generateAiCopy,
  generateAiThumbnail,
};
