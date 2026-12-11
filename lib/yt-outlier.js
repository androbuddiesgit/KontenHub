// YouTube Outlier & Small-Channel Breakout Research Engine (Zero npm dependencies)
// - Autocomplete Suggestions: YouTube Suggest (0 quota, 10-min RAM cache)
// - Outlier Search: YouTube Data API v3 (102 units per fresh 50-video scan: search.list + videos.list + channels.list)
// - 30-min raw result cache so tweaking max_subs / min_views / sort_by costs 0 extra quota!
'use strict';

const { CFG, fetchWithTimeout, toWibIso, todayWibStr } = require('./config');
const { listDestinations, getDestinationRule, readKnowledge } = require('./store');
const { ytAccessToken, callOmniChat } = require('./integrations');
const { parseJsonLoose } = require('./ai-tools');
const { recordYtQuota } = require('./yt-quota');

const SUGGEST_CACHE = new Map(); // key -> { ts, items }
const SUGGEST_TTL_MS = 10 * 60 * 1000;
const RAW_SEARCH_CACHE = new Map(); // key -> { ts, fetched_at, total_scanned, raw_items }
const RAW_SEARCH_TTL_MS = 30 * 60 * 1000;

function clearYtOutlierCache() {
  SUGGEST_CACHE.clear();
  RAW_SEARCH_CACHE.clear();
}

function getYtApiBase() {
  return String(CFG.YT_API_BASE || process.env.YT_API_BASE || 'https://www.googleapis.com/youtube/v3').replace(/\/$/, '');
}

function getYtSuggestBase() {
  return String(CFG.YT_SUGGEST_URL || process.env.YT_SUGGEST_URL || 'https://suggestqueries.google.com/complete/search');
}

// Parse ISO 8601 duration (e.g. PT1H23M45S, PT21M5S, PT58S) -> total seconds
function parseIsoDurationSec(iso) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(String(iso || '').trim());
  if (!m) return 0;
  const h = parseInt(m[1] || '0', 10);
  const min = parseInt(m[2] || '0', 10);
  const s = parseInt(m[3] || '0', 10);
  return h * 3600 + min * 60 + s;
}

function formatDurationLabel(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? (h + ':' + pad(m) + ':' + pad(r)) : (m + ':' + pad(r));
}

// 1) YouTube Autocomplete Suggestions (0 kuota YouTube API!)
async function fetchYtSuggestions(query, opts) {
  opts = opts || {};
  const q = String(query || '').trim();
  if (!q) return { query: '', suggestions: [], cached: false };
  const hl = String(opts.hl || 'id').trim().slice(0, 8);
  const gl = String(opts.gl || 'ID').trim().slice(0, 8);
  const cacheKey = (q.toLowerCase() + '|' + hl + '|' + gl);
  const now = Date.now();
  const hit = SUGGEST_CACHE.get(cacheKey);
  if (hit && (now - hit.ts) < SUGGEST_TTL_MS) {
    return { query: q, suggestions: hit.items.slice(), cached: true };
  }

  const params = new URLSearchParams({
    client: 'firefox',
    ds: 'yt',
    q,
  });
  if (hl) params.set('hl', hl);
  if (gl) params.set('gl', gl);
  const url = getYtSuggestBase() + '?' + params.toString();
  const res = await fetchWithTimeout(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 KontenHub-Outlier/1.0' },
  }, 10000);
  if (!res.ok) {
    throw new Error('YouTube suggest HTTP ' + res.status);
  }
  const data = await res.json();
  // Format Firefox suggest: [query, [suggestion1, suggestion2, ...]]
  const rawList = Array.isArray(data) && Array.isArray(data[1]) ? data[1] : [];
  const suggestions = [...new Set(rawList.map(x => String(x || '').trim()).filter(Boolean))].slice(0, 12);
  SUGGEST_CACHE.set(cacheKey, { ts: now, items: suggestions });
  if (SUGGEST_CACHE.size > 150) {
    const firstKey = SUGGEST_CACHE.keys().next().value;
    if (firstKey) SUGGEST_CACHE.delete(firstKey);
  }
  return { query: q, suggestions, cached: false };
}

// Resolve auth untuk YouTube Data API v3: pakai YT_API_KEY bila ada, kalau tidak pakai OAuth token channel YT yang aktif
async function resolveYtReadAuth(preferredChannel) {
  const apiKey = String(CFG.YT_API_KEY || '').trim();
  if (apiKey) {
    return { mode: 'api_key', apiKey, headers: {}, channel: 'api_key' };
  }
  const ytDests = listDestinations(true).filter(d => d.platform === 'youtube');
  const candidates = [];
  if (preferredChannel) {
    const pref = ytDests.find(d => d.id === preferredChannel);
    if (pref) candidates.push(pref);
  }
  for (const d of ytDests) {
    if (!candidates.includes(d) && d.env_token_key && CFG[d.env_token_key]) {
      candidates.push(d);
    }
  }
  if (!candidates.length) {
    throw Object.assign(
      new Error('Belum ada token OAuth YouTube aktif maupun YT_API_KEY di .env — lakukan Re-auth YouTube di Pengaturan terlebih dahulu'),
      { status: 400 }
    );
  }
  let lastErr = null;
  for (const d of candidates) {
    try {
      const token = await ytAccessToken(d.id);
      return { mode: 'oauth', apiKey: '', headers: { Authorization: 'Bearer ' + token }, channel: d.id };
    } catch (e) {
      lastErr = e;
    }
  }
  throw Object.assign(
    new Error('Gagal mendapatkan akses YouTube Data API v3 (perlu Re-auth YouTube): ' + String((lastErr && lastErr.message) || lastErr)),
    { status: 401, needs_reauth: true }
  );
}

async function ytApiGet(endpoint, paramsObj, auth) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(paramsObj || {})) {
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  }
  if (auth.mode === 'api_key' && auth.apiKey) params.set('key', auth.apiKey);
  const url = getYtApiBase() + '/' + endpoint + '?' + params.toString();
  const res = await fetchWithTimeout(url, { headers: auth.headers || {} }, 25000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = (data && data.error && data.error.message) || JSON.stringify(data).slice(0, 220);
    const err = new Error('YouTube API ' + endpoint + ' HTTP ' + res.status + ': ' + reason);
    err.status = res.status === 401 ? 401 : (res.status === 403 ? 403 : 502);
    if (res.status === 401) err.needs_reauth = true;
    throw err;
  }
  return data;
}

function computePublishedAfter(uploadDate) {
  const now = Date.now();
  const u = String(uploadDate || 'this_month').toLowerCase();
  if (u === 'today' || u === '24h') return new Date(now - 1 * 86400000).toISOString();
  if (u === 'this_week' || u === '7d') return new Date(now - 7 * 86400000).toISOString();
  if (u === 'this_month' || u === '30d') return new Date(now - 30 * 86400000).toISOString();
  if (u === '3_months' || u === '90d') return new Date(now - 90 * 86400000).toISOString();
  if (u === 'this_year' || u === '365d') return new Date(now - 365 * 86400000).toISOString();
  return null; // 'any'
}

// 2) YouTube Outlier Search (Filter Duration + Upload Date + Popularity + Max Subscribers + Min Views)
async function searchYtOutliers(opts) {
  opts = opts || {};
  const query = String(opts.query || '').trim();
  if (!query) throw Object.assign(new Error('kata kunci niche (query) wajib diisi'), { status: 400 });

  const duration = ['long', 'short', 'medium', 'any'].includes(String(opts.duration || '').toLowerCase())
    ? String(opts.duration).toLowerCase()
    : 'long';
  const uploadDate = ['today', 'this_week', 'this_month', '3_months', 'this_year', 'any'].includes(String(opts.upload_date || '').toLowerCase())
    ? String(opts.upload_date).toLowerCase()
    : 'this_month';
  const order = ['viewCount', 'relevance', 'date'].includes(String(opts.order || ''))
    ? String(opts.order)
    : 'viewCount';
  const sortBy = ['views', 'ratio', 'newest'].includes(String(opts.sort_by || '').toLowerCase())
    ? String(opts.sort_by).toLowerCase()
    : 'views';
  const maxSubs = opts.max_subs === '' || opts.max_subs === null || opts.max_subs === undefined
    ? 2000
    : Math.max(0, parseInt(opts.max_subs, 10) || 0);
  const minViews = opts.min_views === '' || opts.min_views === null || opts.min_views === undefined
    ? 1000
    : Math.max(0, parseInt(opts.min_views, 10) || 0);
  const includeHiddenSubs = !!opts.include_hidden_subs;
  const region = String(opts.region || '').trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
  const lang = String(opts.lang || '').trim().toLowerCase().replace(/[^a-z]/g, '').slice(0, 2);
  const maxResults = Math.min(Math.max(parseInt(opts.max_results || '50', 10) || 50, 5), 50);
  const pages = Math.min(Math.max(parseInt(opts.pages || '1', 10) || 1, 1), 3);
  const forceRefresh = !!opts.refresh;

  const rawKey = [query.toLowerCase(), duration, uploadDate, order, region, lang, maxResults, pages].join('|');
  const now = Date.now();
  let rawEntry = !forceRefresh ? RAW_SEARCH_CACHE.get(rawKey) : null;
  let cached = false;
  let quotaCost = 0;

  if (rawEntry && (now - rawEntry.ts) < RAW_SEARCH_TTL_MS) {
    cached = true;
  } else {
    const auth = await resolveYtReadAuth(opts.channel || '');
    const seenVideoIds = new Set();
    const rawMerged = [];
    let pageToken = '';
    let pagesFetched = 0;

    for (let p = 0; p < pages; p++) {
      const searchParams = {
        part: 'snippet',
        type: 'video',
        q: query,
        order,
        maxResults,
      };
      if (duration !== 'any') searchParams.videoDuration = duration;
      const pubAfter = computePublishedAfter(uploadDate);
      if (pubAfter) searchParams.publishedAfter = pubAfter;
      if (region) searchParams.regionCode = region;
      if (lang) searchParams.relevanceLanguage = lang;
      if (pageToken) searchParams.pageToken = pageToken;

      const searchData = await ytApiGet('search', searchParams, auth);
      quotaCost += 100;
      recordYtQuota('search.list', 100, 'outlier:' + query.slice(0, 40) + ':p' + (p + 1));
      pagesFetched++;
      const sItems = Array.isArray(searchData.items) ? searchData.items : [];
      const videoIds = [];
      for (const i of sItems) {
        const vid = i && i.id && i.id.videoId;
        if (vid && !seenVideoIds.has(vid)) {
          seenVideoIds.add(vid);
          videoIds.push(vid);
        }
      }

      if (videoIds.length) {
        const vidData = await ytApiGet('videos', {
          part: 'snippet,statistics,contentDetails',
          id: videoIds.join(','),
          maxResults: 50,
        }, auth);
        quotaCost += 1;
        recordYtQuota('videos.list', 1, 'outlier:p' + (p + 1));
        const vItems = Array.isArray(vidData.items) ? vidData.items : [];
        const channelIds = [...new Set(vItems.map(v => v && v.snippet && v.snippet.channelId).filter(Boolean))];

        const chMap = {};
        if (channelIds.length) {
          const chData = await ytApiGet('channels', {
            part: 'snippet,statistics',
            id: channelIds.join(','),
            maxResults: 50,
          }, auth);
          quotaCost += 1;
          recordYtQuota('channels.list', 1, 'outlier:p' + (p + 1));
          for (const c of (chData.items || [])) {
            if (c && c.id) chMap[c.id] = c;
          }
        }

        for (const v of vItems) {
          const sn = v.snippet || {};
          const st = v.statistics || {};
          const cd = v.contentDetails || {};
          const ch = chMap[sn.channelId] || {};
          const chSt = ch.statistics || {};
          const chSn = ch.snippet || {};

          const views = parseInt(st.viewCount || '0', 10) || 0;
          const likes = parseInt(st.likeCount || '0', 10) || 0;
          const comments = parseInt(st.commentCount || '0', 10) || 0;
          const hiddenSubs = !!chSt.hiddenSubscriberCount;
          const subscribers = hiddenSubs ? null : (parseInt(chSt.subscriberCount || '0', 10) || 0);
          const durationSec = parseIsoDurationSec(cd.duration);
          const outlierRatio = subscribers != null
            ? Math.round((views / Math.max(subscribers, 1)) * 10) / 10
            : null;
          const thumbs = sn.thumbnails || {};
          const thumbUrl = (thumbs.medium && thumbs.medium.url) || (thumbs.high && thumbs.high.url) || (thumbs.default && thumbs.default.url) || '';
          const pubIso = sn.publishedAt || null;

          rawMerged.push({
            video_id: v.id,
            url: 'https://www.youtube.com/watch?v=' + v.id,
            thumbnail: thumbUrl,
            title: String(sn.title || ''),
            description_preview: String(sn.description || '').replace(/\s+/g, ' ').trim().slice(0, 220),
            channel_id: sn.channelId || '',
            channel_title: String(sn.channelTitle || chSn.title || ''),
            channel_handle: String(chSn.customUrl || ''),
            channel_url: sn.channelId ? ('https://www.youtube.com/channel/' + sn.channelId) : '',
            published_at: pubIso,
            published_at_wib: pubIso ? toWibIso(pubIso) : null,
            duration_sec: durationSec,
            duration_label: formatDurationLabel(durationSec),
            is_short: durationSec > 0 && durationSec <= 180,
            views,
            likes,
            comments,
            subscribers,
            hidden_subs: hiddenSubs,
            outlier_ratio: outlierRatio,
          });
        }
      }

      pageToken = String(searchData.nextPageToken || '').trim();
      if (!pageToken) break;
    }

    rawEntry = {
      ts: now,
      fetched_at: new Date(now).toISOString(),
      total_scanned: rawMerged.length,
      pages_fetched: pagesFetched,
      raw_items: rawMerged,
    };
    RAW_SEARCH_CACHE.set(rawKey, rawEntry);
    if (RAW_SEARCH_CACHE.size > 60) {
      const firstKey = RAW_SEARCH_CACHE.keys().next().value;
      if (firstKey) RAW_SEARCH_CACHE.delete(firstKey);
    }
  }

  // Filter durasi + views dulu agar kita tahu channel terkecil pada hasil yang valid secara durasi & views
  const durAndViewsPool = rawEntry.raw_items.filter(item => {
    if (duration === 'short' && item.duration_sec > 180) return false;
    if (duration === 'long' && item.duration_sec > 0 && item.duration_sec < 1200) return false;
    if (minViews > 0 && item.views < minViews) return false;
    return true;
  });

  const visibleSubPool = durAndViewsPool.filter(item => !item.hidden_subs && item.subscribers != null);
  const smallestSubsScanned = visibleSubPool.length
    ? Math.min(...visibleSubPool.map(i => i.subscribers))
    : null;

  const filtered = durAndViewsPool.filter(item => {
    if (maxSubs > 0) {
      if (item.hidden_subs) {
        if (!includeHiddenSubs) return false;
      } else if (item.subscribers > maxSubs) {
        return false;
      }
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (sortBy === 'ratio') {
      const ra = a.outlier_ratio != null ? a.outlier_ratio : -1;
      const rb = b.outlier_ratio != null ? b.outlier_ratio : -1;
      if (rb !== ra) return rb - ra;
      return b.views - a.views;
    }
    if (sortBy === 'newest') {
      return String(b.published_at || '').localeCompare(String(a.published_at || ''));
    }
    return b.views - a.views;
  });

  // Kandidat terdekat (channel terkecil) saat exact match = 0 agar daftar tidak pernah kosong membingungkan
  const nearMatches = filtered.length === 0
    ? visibleSubPool.slice().sort((a, b) => {
        if (a.subscribers !== b.subscribers) return a.subscribers - b.subscribers;
        return b.views - a.views;
      }).slice(0, 12)
    : [];

  return {
    query,
    filters: {
      duration,
      upload_date: uploadDate,
      order,
      sort_by: sortBy,
      max_subs: maxSubs,
      min_views: minViews,
      include_hidden_subs: includeHiddenSubs,
      region: region || null,
      lang: lang || null,
      max_results: maxResults,
      pages,
    },
    cached,
    quota_cost: quotaCost,
    pages_fetched: rawEntry.pages_fetched || 1,
    fetched_at: rawEntry.fetched_at,
    fetched_at_wib: toWibIso(rawEntry.fetched_at),
    total_scanned: rawEntry.total_scanned,
    matched_count: filtered.length,
    smallest_subs_scanned: smallestSubsScanned,
    near_matches: nearMatches,
    items: filtered,
  };
}

function formatNumCompact(n) {
  const v = Number(n) || 0;
  if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(v);
}

// 3) Siapkan payload ide Bank Konten dari video outlier (lolos syarat sumber spesifik + URL + tanggal!)
function buildOutlierBankItem(video, targetDest, customTitle, customAngle) {
  const target = String(targetDest || 'yt-moodbyte').trim();
  const vTitle = String(customTitle || (video && video.title) || '').trim();
  const chTitle = String((video && video.channel_title) || 'YouTube Channel').trim();
  const views = Number((video && video.views) || 0);
  const subs = video && video.subscribers != null ? Number(video.subscribers) : null;
  const ratio = video && video.outlier_ratio != null ? video.outlier_ratio : null;
  const dur = String((video && video.duration_label) || '-');
  const pub = video && video.published_at_wib ? String(video.published_at_wib).slice(0, 10) : todayWibStr();
  const subTxt = subs != null ? (formatNumCompact(subs) + ' sub') : 'sub tersembunyi';
  const ratioTxt = ratio != null ? (' (' + ratio + 'x breakout)') : '';
  const defaultAngle = 'Referensi outlier YouTube dari channel kecil "' + chTitle + '" (' + subTxt + ') yang meraih ' +
    formatNumCompact(views) + ' views' + ratioTxt + ' sejak ' + pub + ' (durasi ' + dur + '). ' +
    'Pelajari struktur hook, kemasan judul, dan topik utamanya lalu adaptasi secara orisinal sesuai identitas channel ' + target + '.';

  return {
    target,
    title: vTitle.slice(0, 160),
    hook: (vTitle.split(/[\|\-–—:]/)[0] || vTitle).trim().slice(0, 80),
    angle: String(customAngle || defaultAngle).slice(0, 500),
    why_trending: 'Outlier channel kecil: ' + formatNumCompact(views) + ' views pada channel ' + subTxt + ratioTxt + ' (upload ' + pub + ').',
    source_name: 'YouTube Outlier — ' + chTitle,
    source_url: String((video && video.url) || '').trim(),
    research_date: todayWibStr(),
    notes: 'video_id=' + String((video && video.video_id) || '') + ' | views=' + views + ' | subs=' + (subs != null ? subs : 'hidden') + ' | dur=' + dur,
  };
}

// 4) Minta Otak AI (OmniRoute) meramu 3 ide adaptasi orisinal dari video outlier sesuai rule channel target
async function adaptOutlierIdeaWithAi(video, targetDest, actor) {
  const target = String(targetDest || 'yt-moodbyte').trim();
  const rule = getDestinationRule(target);
  const k = readKnowledge();
  const vTitle = String((video && video.title) || '').trim();
  if (!vTitle) throw Object.assign(new Error('data video outlier (title) wajib diisi'), { status: 400 });

  const views = Number((video && video.views) || 0);
  const subs = video && video.subscribers != null ? Number(video.subscribers) : null;
  const ratio = video && video.outlier_ratio != null ? video.outlier_ratio : null;
  const chTitle = String((video && video.channel_title) || 'YouTube').trim();
  const videoUrl = String((video && video.url) || '').trim();

  const langInstr = rule && rule.language === 'en'
    ? 'Bahasa judul & hook WAJIB English (sesuai rule destinasi).'
    : 'Bahasa judul & hook WAJIB Bahasa Indonesia (sesuai rule destinasi).';

  const prompt = [
    'Kamu adalah konsultan strategi YouTube untuk KontenHub.',
    'Analisis video outlier YouTube berikut (channel kecil tapi views tinggi):',
    '- Judul referensi: ' + vTitle,
    '- Channel: ' + chTitle + ' (' + (subs != null ? subs + ' subscribers' : 'sub tersembunyi') + ')',
    '- Views: ' + views + (ratio != null ? (' (Outlier ' + ratio + 'x)') : ''),
    '- Durasi: ' + String((video && video.duration_label) || '-') + ' | Upload: ' + String((video && video.published_at_wib) || '-'),
    '- URL: ' + videoUrl,
    '',
    'Target channel milik kita: ' + target + ' (' + (rule.name || target) + ')',
    '- Format: ' + (rule.format || '-'),
    '- Rule judul: ' + (rule.title_rules || '-'),
    '- Catatan brand: ' + (rule.notes || '') + ' | ' + String(k.brand || '').slice(0, 300),
    '- ' + langInstr,
    '',
    'Buat TEPAT 3 ide adaptasi ORISINAL (jangan menjiplak persis, hindari kata clickbait generik seperti "Bikin Emosi", "Auto Nangis", "Gak Nyangka").',
    'Balas HANYA JSON murni berbentuk array 3 objek:',
    '[{"title":"...","hook":"2-7 kata tajam","angle":"penjelasan spesifik >= 45 karakter tentang apa yang dibahas dan kenapa menarik untuk audiens channel kita"}]',
  ].join('\n');

  const out = await callOmniChat([
    { role: 'system', content: 'You output strict valid JSON arrays only. No markdown fences or extra prose.' },
    { role: 'user', content: prompt },
  ], { agent: actor || 'yogi', action: 'yt_outlier_adapt', max_tokens: 900, temperature: 0.7 });

  const parsed = parseJsonLoose(out.text);
  const arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.ideas) ? parsed.ideas : []);
  const ideas = arr.slice(0, 3).map(it => ({
    target,
    title: String((it && it.title) || '').trim().slice(0, 160),
    hook: String((it && it.hook) || '').trim().slice(0, 120),
    angle: String((it && it.angle) || '').trim().slice(0, 500),
    source_name: 'YouTube Outlier — ' + chTitle,
    source_url: videoUrl,
    research_date: todayWibStr(),
    why_trending: 'Adaptasi AI dari outlier ' + formatNumCompact(views) + ' views / ' + (subs != null ? formatNumCompact(subs) + ' sub' : 'sub hidden') + (ratio != null ? (' (' + ratio + 'x)') : ''),
  })).filter(it => it.title);

  if (!ideas.length) {
    throw Object.assign(new Error('AI gagal membentuk JSON ide adaptasi — silakan coba lagi'), { status: 502 });
  }
  return { ok: true, model: out.model, target, ideas };
}

module.exports = {
  clearYtOutlierCache,
  parseIsoDurationSec,
  formatDurationLabel,
  fetchYtSuggestions,
  searchYtOutliers,
  buildOutlierBankItem,
  adaptOutlierIdeaWithAi,
};
