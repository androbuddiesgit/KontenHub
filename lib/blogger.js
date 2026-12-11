// Blogger API v3 Integration (Zero npm dependencies)
// Supports: OAuth 2.0 (reusing existing KontenHub OAuth client or dedicated BLOGGER_CLIENT_*),
// blog discovery (blogs.listByUser self), publish/draft/schedule (posts.insert + posts.publish?publishDate=),
// post-publish HTTP 200 URL verification, and lightweight Markdown-to-HTML conversion.
// Note: v1 article jobs use HTML text + already-hosted image URLs (direct image upload to Blogger is deferred).
'use strict';

const { CFG, updateEnvKey, fetchWithTimeout } = require('./config');
const { getDestination, updateDestination, listDestinations } = require('./store');

const BLOGGER_SCOPE = 'https://www.googleapis.com/auth/blogger';
const BLOGGER_ACCESS_CACHE = {}; // { [destId]: { token, exp } }

function getBloggerApiBase() {
  return String(CFG.BLOGGER_API_BASE || process.env.BLOGGER_API_BASE || 'https://www.googleapis.com/blogger/v3').replace(/\/$/, '');
}

function getBloggerTokenUrl() {
  return String(CFG.BLOGGER_TOKEN_URL || process.env.BLOGGER_TOKEN_URL || 'https://oauth2.googleapis.com/token');
}

function getBloggerOAuthClient() {
  const clientId = CFG.BLOGGER_CLIENT_ID || CFG.YT_CLIENT_ID || '';
  const clientSecret = CFG.BLOGGER_CLIENT_SECRET || CFG.YT_CLIENT_SECRET || '';
  const usingSharedYtClient = !CFG.BLOGGER_CLIENT_ID && !!CFG.YT_CLIENT_ID;
  return { clientId, clientSecret, usingSharedYtClient };
}

function resolveBloggerDest(idOrAlias) {
  const raw = String(idOrAlias || 'blogger-teknopedia').toLowerCase().trim();
  const direct = getDestination(raw);
  if (direct && direct.platform === 'blogger') return direct;
  const prefixed = getDestination('blogger-' + raw);
  if (prefixed && prefixed.platform === 'blogger') return prefixed;
  const first = listDestinations(true).find(d => d.platform === 'blogger');
  return first || null;
}

function clearBloggerAccess(destId) {
  if (destId) delete BLOGGER_ACCESS_CACHE[destId];
  else for (const k of Object.keys(BLOGGER_ACCESS_CACHE)) delete BLOGGER_ACCESS_CACHE[k];
}

function bloggerAuthUrl(destId) {
  const dest = resolveBloggerDest(destId);
  if (!dest) throw Object.assign(new Error('destinasi Blogger tidak dikenal: ' + destId), { status: 400 });
  const { clientId } = getBloggerOAuthClient();
  if (!clientId) {
    throw Object.assign(new Error('BLOGGER_CLIENT_ID / YT_CLIENT_ID belum diset di .env'), { status: 400 });
  }
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: 'http://localhost',
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    scope: BLOGGER_SCOPE,
  });
  if (dest.blogger_login_hint) {
    params.set('login_hint', dest.blogger_login_hint);
  }
  return {
    channel: dest.id,
    scope: BLOGGER_SCOPE,
    url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString(),
  };
}

async function bloggerAccessToken(destId) {
  const dest = resolveBloggerDest(destId);
  if (!dest) throw new Error('destinasi Blogger tidak dikenal: ' + destId);
  const now = Date.now();
  const cached = BLOGGER_ACCESS_CACHE[dest.id];
  if (cached && cached.exp > now + 60000) return cached.token;

  const { clientId, clientSecret } = getBloggerOAuthClient();
  const envKey = dest.env_token_key || 'BLOGGER_REFRESH_TOKEN';
  const refresh = CFG[envKey] || CFG.BLOGGER_REFRESH_TOKEN || '';
  if (!clientId || !clientSecret) {
    throw new Error('BLOGGER_CLIENT_ID / BLOGGER_CLIENT_SECRET (atau YT_CLIENT_ID/SECRET) belum diset di .env');
  }
  if (!refresh) {
    throw new Error(envKey + ' belum diset di .env (lakukan Re-auth Blogger dulu)');
  }
  const r = await fetchWithTimeout(getBloggerTokenUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refresh,
      grant_type: 'refresh_token',
    }),
  }, 20000);
  const d = await r.json().catch(() => ({}));
  if (!d.access_token) {
    throw new Error('Blogger OAuth refresh gagal (' + dest.id + '): ' + JSON.stringify(d).slice(0, 220));
  }
  BLOGGER_ACCESS_CACHE[dest.id] = {
    token: d.access_token,
    exp: now + ((d.expires_in || 3600) * 1000),
  };
  return d.access_token;
}

// Discover blog ID lewat blogs.listByUser(userId="self") — tidak pernah hardcode/tebak ID
async function discoverBloggerBlogs(destId, accessTokenOverride) {
  const dest = resolveBloggerDest(destId);
  if (!dest) throw new Error('destinasi Blogger tidak dikenal: ' + destId);
  const token = accessTokenOverride || await bloggerAccessToken(dest.id);
  const r = await fetchWithTimeout(getBloggerApiBase() + '/users/self/blogs', {
    headers: { Authorization: 'Bearer ' + token },
  }, 20000);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new Error('Blogger blogs.listByUser HTTP ' + r.status + ': ' + JSON.stringify(d).slice(0, 250));
  }
  const items = Array.isArray(d.items) ? d.items : [];
  const blogs = items.map(b => ({
    id: String(b.id || ''),
    name: String(b.name || ''),
    url: String(b.url || ''),
    posts_total: b.posts && typeof b.posts.totalItems === 'number' ? b.posts.totalItems : null,
    status: b.status || 'LIVE',
  })).filter(b => b.id);

  const wantDomain = String(dest.blog_domain || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  let matched = null;
  if (wantDomain) {
    matched = blogs.find(b => b.url.toLowerCase().includes(wantDomain)) || null;
  }
  if (!matched && blogs.length === 1) {
    matched = blogs[0];
  }
  if (matched && matched.id) {
    updateEnvKey('BLOGGER_BLOG_ID', matched.id);
    try { updateDestination(dest.id, { blog_id: matched.id }); } catch (e) {}
  }
  return { channel: dest.id, blogs, matched_blog: matched };
}

async function bloggerExchangeAuthCode(destId, rawCode) {
  const dest = resolveBloggerDest(destId);
  if (!dest) throw Object.assign(new Error('destinasi Blogger tidak dikenal: ' + destId), { status: 400 });
  const { clientId, clientSecret } = getBloggerOAuthClient();
  if (!clientId || !clientSecret) {
    throw Object.assign(new Error('BLOGGER_CLIENT_ID / BLOGGER_CLIENT_SECRET belum diset di .env'), { status: 400 });
  }
  const code = String(rawCode || '').trim();
  if (!code) throw Object.assign(new Error('code wajib diisi'), { status: 400 });
  const tok = await fetchWithTimeout(getBloggerTokenUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: 'http://localhost',
      grant_type: 'authorization_code',
    }),
  }, 20000);
  const d = await tok.json().catch(() => ({}));
  if (!d.refresh_token) {
    throw Object.assign(new Error('tidak ada refresh_token dari Google (pastikan login dengan akun pemilik blog & klik Allow): ' + JSON.stringify(d).slice(0, 180)), { status: 400 });
  }
  const envKey = dest.env_token_key || 'BLOGGER_REFRESH_TOKEN';
  updateEnvKey(envKey, d.refresh_token);
  const nowIso = new Date().toISOString();
  try { updateDestination(dest.id, { token_updated_at: nowIso }); } catch (e) {}
  clearBloggerAccess(dest.id);

  // Otomatis jalankan Blog ID discovery setelah OAuth sukses
  let discovery = null;
  let discoveryError = null;
  try {
    discovery = await discoverBloggerBlogs(dest.id, d.access_token || null);
  } catch (e) {
    discoveryError = String((e && e.message) || e);
  }
  return {
    ok: true,
    channel: dest.id,
    env_key: envKey,
    token_updated_at: nowIso,
    blog_id: (discovery && discovery.matched_blog && discovery.matched_blog.id) || CFG.BLOGGER_BLOG_ID || '',
    blogs: (discovery && discovery.blogs) || [],
    matched_blog: (discovery && discovery.matched_blog) || null,
    discovery_error: discoveryError,
  };
}

// Publish / Draft / Schedule artikel ke Blogger API v3
async function postToBlogger(job) {
  const dest = resolveBloggerDest(job.target);
  if (!dest) throw new Error('target Blogger tidak dikenal: ' + job.target);
  const title = String(job.title || '').trim();
  const content = String(job.content || '').trim();
  if (!title) throw new Error('judul artikel wajib diisi');
  if (!content) throw new Error('konten HTML artikel wajib diisi');

  const token = await bloggerAccessToken(dest.id);
  let blogId = String(dest.blog_id || CFG.BLOGGER_BLOG_ID || '').trim();
  if (!blogId) {
    const disc = await discoverBloggerBlogs(dest.id, token);
    if (disc.matched_blog && disc.matched_blog.id) {
      blogId = disc.matched_blog.id;
    }
  }
  if (!blogId) {
    throw new Error('BLOGGER_BLOG_ID belum ditemukan — jalankan discovery blog (blogs.listByUser) setelah OAuth Blogger');
  }

  const labels = Array.isArray(job.labels)
    ? job.labels.map(s => String(s).trim()).filter(Boolean)
    : (Array.isArray(job.tags) ? job.tags.map(s => String(s).trim()).filter(Boolean) : []);

  const isDraft = !!job.is_draft;
  const rawPubDate = job.publish_date || job.scheduled_at || null;
  let publishDateIso = null;
  let isFutureSchedule = false;
  if (rawPubDate) {
    const dt = new Date(rawPubDate);
    if (!isNaN(dt.getTime())) {
      publishDateIso = dt.toISOString();
      if (!isDraft && dt.getTime() > Date.now() + 60 * 1000) {
        isFutureSchedule = true;
      }
    }
  }

  const base = getBloggerApiBase();
  const postBody = {
    kind: 'blogger#post',
    title,
    content,
  };
  if (labels.length) postBody.labels = labels;
  if (publishDateIso) postBody.published = publishDateIso;

  // 1) Jika isDraft ATAU jadwal masa depan -> insert sebagai draft dulu
  const insertIsDraft = isDraft || isFutureSchedule;
  const insRes = await fetchWithTimeout(
    base + '/blogs/' + encodeURIComponent(blogId) + '/posts?isDraft=' + (insertIsDraft ? 'true' : 'false'),
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(postBody),
    },
    30000
  );
  const insData = await insRes.json().catch(() => ({}));
  if (!insRes.ok || !insData.id) {
    throw new Error('Blogger posts.insert HTTP ' + insRes.status + ': ' + JSON.stringify(insData).slice(0, 260));
  }

  // 2) Jika jadwal masa depan (bukan draft permanen) -> jadwalkan via posts.publish?publishDate=...
  if (isFutureSchedule && publishDateIso) {
    const pubUrl = base + '/blogs/' + encodeURIComponent(blogId) + '/posts/' + encodeURIComponent(insData.id) +
      '/publish?publishDate=' + encodeURIComponent(publishDateIso);
    const pubRes = await fetchWithTimeout(pubUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
    }, 25000);
    const pubData = await pubRes.json().catch(() => ({}));
    if (!pubRes.ok) {
      throw new Error('Blogger posts.publish (schedule) HTTP ' + pubRes.status + ': ' + JSON.stringify(pubData).slice(0, 260));
    }
    return {
      post_id: String(pubData.id || insData.id),
      url: String(pubData.url || insData.url || ''),
      blog_id: blogId,
      status: String(pubData.status || 'SCHEDULED'),
      is_draft: false,
      scheduled_on_blogger: true,
      publish_date: publishDateIso,
    };
  }

  return {
    post_id: String(insData.id),
    url: String(insData.url || ''),
    blog_id: blogId,
    status: String(insData.status || (isDraft ? 'DRAFT' : 'LIVE')),
    is_draft: isDraft,
    scheduled_on_blogger: false,
    publish_date: publishDateIso || (insData.published || null),
  };
}

async function getBloggerPost(blogId, postId, destId) {
  const token = await bloggerAccessToken(destId);
  const r = await fetchWithTimeout(
    getBloggerApiBase() + '/blogs/' + encodeURIComponent(blogId) + '/posts/' + encodeURIComponent(postId),
    { headers: { Authorization: 'Bearer ' + token } },
    20000
  );
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Blogger posts.get HTTP ' + r.status + ': ' + JSON.stringify(d).slice(0, 200));
  return d;
}

// Sinkronisasi edit konten / label / geser jadwal terbit pada artikel Blogger yang sudah ter-upload
async function updateBloggerPost(job, opts) {
  opts = opts || {};
  const dest = resolveBloggerDest(job.target);
  if (!dest) throw new Error('target Blogger tidak dikenal: ' + job.target);
  const resObj = (job && job.result) || {};
  const postId = resObj.post_id || job.platform_post_id || '';
  const blogId = String(resObj.blog_id || dest.blog_id || CFG.BLOGGER_BLOG_ID || '').trim();
  if (!postId || !blogId) throw new Error('blog_id / post_id Blogger tidak ditemukan pada job ' + job.id);

  const token = await bloggerAccessToken(dest.id);
  const base = getBloggerApiBase();
  const labels = Array.isArray(job.labels)
    ? job.labels.map(s => String(s).trim()).filter(Boolean)
    : [];
  const newPubRaw = job.scheduled_at || job.publish_date || null;
  const newPubIso = newPubRaw && !isNaN(new Date(newPubRaw).getTime()) ? new Date(newPubRaw).toISOString() : null;

  const updateBody = {
    kind: 'blogger#post',
    id: postId,
    title: String(job.title || '').trim(),
    content: String(job.content || '').trim(),
    labels,
  };
  if (newPubIso) updateBody.published = newPubIso;

  const r = await fetchWithTimeout(
    base + '/blogs/' + encodeURIComponent(blogId) + '/posts/' + encodeURIComponent(postId),
    {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(updateBody),
    },
    25000
  );
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Blogger posts.update HTTP ' + r.status + ': ' + JSON.stringify(d).slice(0, 240));

  // Jika jadwal terbit masa depan digeser pada artikel terjadwal -> revert ke draft lalu publish ulang dengan publishDate baru
  const isScheduled = job.status === 'scheduled_on_platform' || !!resObj.scheduled_on_platform;
  if (isScheduled && opts.scheduleChanged && newPubIso && !job.is_draft) {
    const revRes = await fetchWithTimeout(
      base + '/blogs/' + encodeURIComponent(blogId) + '/posts/' + encodeURIComponent(postId) + '/revert',
      { method: 'POST', headers: { Authorization: 'Bearer ' + token } },
      20000
    );
    if (!revRes.ok && revRes.status !== 400) {
      const t = await revRes.text().catch(() => '');
      throw new Error('Blogger posts.revert HTTP ' + revRes.status + ': ' + t.slice(0, 200));
    }
    const pubUrl = base + '/blogs/' + encodeURIComponent(blogId) + '/posts/' + encodeURIComponent(postId) +
      '/publish?publishDate=' + encodeURIComponent(newPubIso);
    const pubRes = await fetchWithTimeout(pubUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
    }, 25000);
    const pubData = await pubRes.json().catch(() => ({}));
    if (!pubRes.ok) {
      throw new Error('Blogger posts.publish (reschedule) HTTP ' + pubRes.status + ': ' + JSON.stringify(pubData).slice(0, 240));
    }
    return {
      ok: true,
      post_id: String(pubData.id || postId),
      blog_id: blogId,
      url: String(pubData.url || d.url || resObj.url || ''),
      publish_date: newPubIso,
      rescheduled: true,
    };
  }

  return {
    ok: true,
    post_id: String(d.id || postId),
    blog_id: blogId,
    url: String(d.url || resObj.url || ''),
    publish_date: newPubIso || d.published || null,
    rescheduled: false,
  };
}

// Hapus artikel terjadwal / draf di Blogger saat job dibatalkan atau dihapus
async function deleteBloggerPost(job) {
  const dest = resolveBloggerDest(job.target);
  if (!dest) throw new Error('target Blogger tidak dikenal: ' + job.target);
  const resObj = (job && job.result) || {};
  const postId = resObj.post_id || job.platform_post_id || '';
  const blogId = String(resObj.blog_id || dest.blog_id || CFG.BLOGGER_BLOG_ID || '').trim();
  if (!postId || !blogId) return { ok: true, skipped: true, reason: 'no_post_id' };
  const token = await bloggerAccessToken(dest.id);
  const r = await fetchWithTimeout(
    getBloggerApiBase() + '/blogs/' + encodeURIComponent(blogId) + '/posts/' + encodeURIComponent(postId),
    { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } },
    25000
  );
  if (r.status === 204 || r.status === 200 || r.status === 404) {
    return { ok: true, post_id: postId, blog_id: blogId, already_gone: r.status === 404 };
  }
  const t = await r.text().catch(() => '');
  throw new Error('Blogger posts.delete HTTP ' + r.status + ': ' + t.slice(0, 240));
}

// Verifikasi pasca-posting Blogger:
// - Publish langsung (LIVE) ATAU expectPublic=true (setelah jam tayang artikel terjadwal lewat):
//   WAJIB GET post URL mengembalikan HTTP 200. Bila gagal -> ok:false -> job ditandai 'posted_unverified'.
// - Draft / Scheduled sebelum jam tayang: verifikasi post tercatat di Blogger API (posts.get HTTP 200).
async function verifyBloggerPost(job, opts) {
  opts = opts || {};
  const checkedAt = new Date().toISOString();
  const res = (job && job.result) || {};
  const postId = res.post_id || '';
  let postUrl = res.url || '';
  const blogId = res.blog_id || CFG.BLOGGER_BLOG_ID || '';

  if (!postId) {
    return {
      checked_at: checkedAt,
      ok: false,
      checks: { exists: false, url_http_200: false },
      issues: ['post_id Blogger tidak tersedia pada hasil publish'],
    };
  }

  // Untuk draft atau scheduled SEBELUM jam tayang, verifikasi via API posts.get saja
  if (res.is_draft || (res.scheduled_on_blogger && !opts.expectPublic)) {
    try {
      const apiPost = await getBloggerPost(blogId, postId, job.target);
      const ok = !!(apiPost && apiPost.id === postId);
      return {
        checked_at: checkedAt,
        ok,
        checks: { exists: ok, api_status: apiPost.status || res.status || null, url_http_200: null },
        issues: ok ? [] : ['post Blogger tidak ditemukan saat cek ulang via API'],
      };
    } catch (e) {
      return {
        checked_at: checkedAt,
        ok: false,
        checks: { exists: false, url_http_200: null },
        issues: ['gagal verifikasi API Blogger: ' + String((e && e.message) || e).slice(0, 180)],
      };
    }
  }

  // Jika expectPublic=true (artikel terjadwal sudah melewati jam terbit), cek status API dulu untuk URL terbaru & status LIVE
  if (opts.expectPublic && blogId) {
    try {
      const apiPost = await getBloggerPost(blogId, postId, job.target);
      if (apiPost && apiPost.url) postUrl = apiPost.url;
      if (apiPost && apiPost.status && apiPost.status !== 'LIVE') {
        return {
          checked_at: checkedAt,
          ok: false,
          pending_processing: apiPost.status === 'SCHEDULED',
          checks: { exists: true, api_status: apiPost.status, url_http_200: false, url: postUrl },
          issues: ['artikel Blogger masih berstatus ' + apiPost.status + ' (belum LIVE publik)'],
        };
      }
    } catch (e) {
      return {
        checked_at: checkedAt,
        ok: false,
        checks: { exists: false, url_http_200: false, url: postUrl },
        issues: ['gagal cek status publik Blogger API: ' + String((e && e.message) || e).slice(0, 180)],
      };
    }
  }

  // Publish langsung: verifikasi URL publik bisa dibuka (GET, HTTP 200)
  if (!postUrl || !/^https?:\/\//i.test(postUrl)) {
    return {
      checked_at: checkedAt,
      ok: false,
      checks: { exists: true, url_http_200: false },
      issues: ['URL post Blogger tidak valid atau kosong: ' + String(postUrl)],
    };
  }
  try {
    const r = await fetchWithTimeout(postUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': 'KontenHub-Verifier/1.0' },
    }, 15000);
    const ok = r.status === 200;
    return {
      checked_at: checkedAt,
      ok,
      checks: { exists: true, url_http_200: ok, http_status: r.status, url: postUrl },
      issues: ok ? [] : ['URL artikel Blogger mengembalikan HTTP ' + r.status + ' (diharapkan HTTP 200): ' + postUrl],
    };
  } catch (e) {
    return {
      checked_at: checkedAt,
      ok: false,
      checks: { exists: true, url_http_200: false, url: postUrl },
      issues: ['gagal membuka URL artikel Blogger (' + postUrl + '): ' + String((e && e.message) || e).slice(0, 160)],
    };
  }
}

// Konverter ringan Markdown -> HTML (zero npm dependencies, aman untuk konten blog Blogger)
function escapeHtmlBasic(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function inlineMd(text) {
  let s = escapeHtmlBasic(text);
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  s = s.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, '<img src="$2" alt="$1" style="max-width:100%;height:auto;" />');
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return s;
}

function markdownToHtml(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inCode = false;
  let codeBuf = [];
  let listType = null; // 'ul' | 'ol'

  function closeList() {
    if (listType) {
      out.push('</' + listType + '>');
      listType = null;
    }
  }

  for (const rawLine of lines) {
    if (/^```/.test(rawLine.trim())) {
      closeList();
      if (!inCode) {
        inCode = true;
        codeBuf = [];
      } else {
        out.push('<pre><code>' + escapeHtmlBasic(codeBuf.join('\n')) + '</code></pre>');
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(rawLine);
      continue;
    }
    const line = rawLine.trim();
    if (!line) {
      closeList();
      continue;
    }
    const hMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (hMatch) {
      closeList();
      const lvl = hMatch[1].length;
      out.push('<h' + lvl + '>' + inlineMd(hMatch[2]) + '</h' + lvl + '>');
      continue;
    }
    if (/^>\s+/.test(line)) {
      closeList();
      out.push('<blockquote>' + inlineMd(line.replace(/^>\s+/, '')) + '</blockquote>');
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      if (listType !== 'ul') { closeList(); listType = 'ul'; out.push('<ul>'); }
      out.push('<li>' + inlineMd(line.replace(/^[-*]\s+/, '')) + '</li>');
      continue;
    }
    if (/^\d+\.\s+/.test(line)) {
      if (listType !== 'ol') { closeList(); listType = 'ol'; out.push('<ol>'); }
      out.push('<li>' + inlineMd(line.replace(/^\d+\.\s+/, '')) + '</li>');
      continue;
    }
    closeList();
    out.push('<p>' + inlineMd(line) + '</p>');
  }
  closeList();
  if (inCode && codeBuf.length) {
    out.push('<pre><code>' + escapeHtmlBasic(codeBuf.join('\n')) + '</code></pre>');
  }
  return out.join('\n');
}

module.exports = {
  BLOGGER_SCOPE,
  getBloggerApiBase,
  getBloggerTokenUrl,
  getBloggerOAuthClient,
  resolveBloggerDest,
  clearBloggerAccess,
  bloggerAuthUrl,
  bloggerAccessToken,
  discoverBloggerBlogs,
  bloggerExchangeAuthCode,
  postToBlogger,
  getBloggerPost,
  updateBloggerPost,
  deleteBloggerPost,
  verifyBloggerPost,
  markdownToHtml,
};
