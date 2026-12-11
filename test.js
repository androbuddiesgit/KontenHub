// Automated verification suite for KontenHub (Node built-in test runner, zero deps)
// Run: node --test test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kontenhub-test-'));
const NAS_DIR = path.join(TMP, 'nas');
const VID_DIR = path.join(NAS_DIR, 'videos', 'moodbyte-platformer');
const ENV_FILE = path.join(TMP, '.env');
const USERS_FILE = path.join(TMP, 'users.json');
const SESSIONS_FILE = path.join(TMP, 'sessions.json');

fs.mkdirSync(VID_DIR, { recursive: true });
fs.writeFileSync(path.join(VID_DIR, '2026-12-05-test-video.mp4'), Buffer.from('0123456789ABCDEFGHIJ')); // 20 bytes
fs.writeFileSync(path.join(VID_DIR, 'empty.mp4'), Buffer.alloc(0));
fs.writeFileSync(ENV_FILE, 'OMNIROUTE_API_KEY=test-key\nYT_MOODBYTE_REFRESH_TOKEN=old-token\n');

const yogiSalt = '1111222233334444';
const jkowiSalt = '5555666677778888';
const usersSeed = {
  yogi: { hash: 'scrypt$' + yogiSalt + '$' + crypto.scryptSync('yogi-pass', yogiSalt, 64).toString('hex') },
  jkowi: { salt: jkowiSalt, hash: crypto.createHash('sha256').update(jkowiSalt + ':jkowi-pass').digest('hex') },
  vigay: { hash: 'scrypt$' + yogiSalt + '$' + crypto.scryptSync('vigay-pass', yogiSalt, 64).toString('hex') },
};
fs.writeFileSync(USERS_FILE, JSON.stringify(usersSeed, null, 2));

process.env.NAS_ROOT = NAS_DIR;
process.env.CONFIG_PATH = ENV_FILE;
process.env.USERS_PATH = USERS_FILE;
process.env.SESSIONS_PATH = SESSIONS_FILE;
process.env.PORT = '0';

const { createServer } = require('./server');
const { updateEnvKey, toWibDateStr, CFG } = require('./lib/config');
const { SESSIONS, loadPersistedSessions } = require('./lib/auth');
const { aiCircuit, getAiCircuitStatus } = require('./lib/integrations');
const { saveJob, getJob, addJob } = require('./lib/store');
const { recoverStuckJobs, workerTick, isTransientError } = require('./lib/worker');
const { handleTelegramUpdate } = require('./lib/telegram-bot');
const { verifyYouTubePost } = require('./lib/integrations');

let server, baseUrl;

async function req(urlPath, opts) {
  opts = opts || {};
  const headers = Object.assign({}, opts.headers);
  if (opts.cookie) headers.Cookie = opts.cookie;
  const res = await fetch(baseUrl + urlPath, {
    method: opts.method || 'GET',
    headers,
    body: opts.body,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { }
  return { status: res.status, headers: res.headers, text, json };
}

async function loginAs(username, password, extraHeaders) {
  const r = await req('/api/auth/login', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, extraHeaders),
    body: JSON.stringify({ username, password }),
  });
  const setCookie = r.headers.get('set-cookie') || '';
  const m = setCookie.match(/(kontenhub_session=[a-f0-9]{48})/);
  return { res: r, cookie: m ? m[1] : '', setCookie };
}

test.before(async () => {
  server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('1. Static syntax & frontend HTML/CSS/JS integrity (6-menu UX)', () => {
  for (const rel of ['server.js', 'lib/config.js', 'lib/auth.js', 'lib/http-utils.js', 'lib/store.js', 'lib/schedule.js', 'lib/telegram-bot.js', 'lib/integrations.js', 'lib/blogger.js', 'lib/yt-quota.js', 'lib/yt-outlier.js', 'lib/content-gate.js', 'lib/drive-fallback.js', 'lib/ai-tools.js', 'lib/worker.js', 'public/app.js']) {
    const code = fs.readFileSync(path.join(__dirname, rel), 'utf8');
    new vm.Script(code, { filename: rel });
  }
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');

  // Semua CSS var(--...) terdefinisi
  const definedVars = new Set([...css.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map(m => m[1]));
  for (const src of [css, html, js]) {
    for (const m of src.matchAll(/var\((--[a-zA-Z0-9-]+)\)/g)) {
      assert.ok(definedVars.has(m[1]), 'CSS variable tidak terdefinisi: ' + m[1]);
    }
  }
  // Navbar ramping: tepat 6 menu utama
  const navButtons = [...html.matchAll(/<button data-view="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(navButtons, ['dashboard', 'content', 'schedule', 'office', 'analytics', 'status']);

  // Semua getElementById('...') statis di app.js ada di index.html atau dibuat dinamis di app.js
  const allIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  for (const m of js.matchAll(/\bid="([^"]+)"/g)) allIds.add(m[1]);
  for (const m of js.matchAll(/getElementById\('([^']+)'\)/g)) {
    assert.ok(allIds.has(m[1]), 'ID tidak ditemukan di HTML/JS: ' + m[1]);
  }
  // Semua onclick/onchange/oninput/onsubmit="fn(" terdefinisi di app.js
  const definedFns = new Set([...js.matchAll(/function\s+([a-zA-Z0-9_]+)\s*\(/g)].map(m => m[1]));
  for (const src of [html, js]) {
    for (const m of src.matchAll(/\bon(?:click|change|input|submit)="([a-zA-Z0-9_]+)\(/g)) {
      assert.ok(definedFns.has(m[1]), 'Handler inline tidak terdefinisi di app.js: ' + m[1]);
    }
  }
  assert.ok(js.includes('/\\.mp4$/i'), 'regex \\.mp4 harus utuh di public/app.js');
  // Mobile Chat Tim scroll regression checks
  assert.match(css, /\.chat-main\s*\{[^}]*min-height:\s*0/, '.chat-main wajib memiliki min-height: 0');
  assert.match(css, /\.chat-messages\s*\{[^}]*min-height:\s*0/, '.chat-messages wajib memiliki min-height: 0');
  assert.match(css, /\.chat-messages\s*\{[^}]*-webkit-overflow-scrolling:\s*touch/, '.chat-messages wajib memiliki -webkit-overflow-scrolling: touch');
  assert.match(css, /\.chat-shell\s*\{[^}]*height:\s*74vh;\s*height:\s*74dvh;/, '.chat-shell mobile wajib 74dvh dengan fallback 74vh');
});

test('2. Public routes accessible & default-deny auth blocks all protected routes', async () => {
  for (const p of ['/', '/style.css', '/app.js', '/health', '/api/auth/me']) {
    const r = await req(p);
    assert.equal(r.status, 200, p + ' harus 200');
  }
  const protectedGets = [
    '/api/notifications/summary', '/api/queue', '/api/jobs/abc', '/api/videos', '/api/videos/usage',
    '/api/videos/meta', '/api/thumbnails', '/api/discussions?channel=umum',
    '/api/stream?path=videos/moodbyte-platformer/2026-12-05-test-video.mp4',
    '/api/calendar', '/api/analytics', '/api/analytics/yt-auth-url?channel=moodbyte',
    '/api/fb/comments?video_id=123', '/api/yt/comments?video_id=123&channel=moodbyte',
    '/api/settings/telegram', '/api/office/ai/usage', '/api/office/overview',
    '/api/office/status', '/api/office/knowledge', '/api/office/inbox',
    '/api/office/sent', '/api/office/tasks', '/api/office/suggest-assignee',
  ];
  for (const p of protectedGets) {
    const r = await req(p);
    assert.equal(r.status, 401, p + ' harus 401 tanpa login');
  }
});

test('3. Login, scrypt migration, persistent sessions, Secure cookie & rate limiting', async () => {
  const jLogin = await loginAs('jkowi', 'jkowi-pass', { 'x-forwarded-proto': 'https' });
  assert.equal(jLogin.res.status, 200);
  assert.ok(jLogin.setCookie.includes('Secure'));
  const savedUsers = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  assert.ok(savedUsers.jkowi.hash.startsWith('scrypt$'));
  assert.equal(savedUsers.jkowi.salt, undefined);

  // Sesi persisten bertahan setelah simulasi restart (SESSIONS.clear() -> loadPersistedSessions())
  assert.ok(fs.existsSync(SESSIONS_FILE), 'sessions.json harus tersimpan');
  SESSIONS.clear();
  loadPersistedSessions();
  const meAfterRestart = await req('/api/auth/me', { cookie: jLogin.cookie });
  assert.equal(meAfterRestart.json.user, 'jkowi', 'Sesi harus bertahan pasca-restart');

  for (let i = 0; i < 10; i++) {
    const fail = await loginAs('yogi', 'salah-' + i, { 'x-forwarded-for': '203.0.113.99' });
    assert.equal(fail.res.status, 401);
  }
  const blocked = await loginAs('yogi', 'yogi-pass', { 'x-forwarded-for': '203.0.113.99' });
  assert.equal(blocked.res.status, 429);
});

test('4. Security: Mass Assignment, Path Traversal, Owner-only routes, Invalid JSON', async () => {
  const { cookie: jCookie } = await loginAs('jkowi', 'jkowi-pass');

  const evil = await req('/api/queue', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'fb-moodbyte', id: '../../../users', status: 'posted', created_by: 'yogi', dry_run: true,
    }),
  });
  assert.equal(evil.status, 201);
  assert.match(evil.json.job.id, /^[a-z0-9]+$/);
  assert.equal(evil.json.job.status, 'queued');
  assert.equal(evil.json.job.created_by, 'jkowi');
  await req('/api/jobs/' + evil.json.job.id, { method: 'DELETE', cookie: jCookie });

  assert.equal((await req('/api/jobs/..%2F..%2Fusers', { cookie: jCookie })).status, 404);
  assert.equal((await req('/api/analytics/yt-auth-code', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'moodbyte', code: 'dummy' }),
  })).status, 403);
  assert.equal((await req('/api/settings/telegram', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bot_token: 'x', chat_id: '1' }),
  })).status, 403);
  assert.equal((await req('/api/queue', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' }, body: '{broken',
  })).status, 400);
  assert.equal((await req('/api/queue', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' }, body: 'null',
  })).status, 400);
});

test('5. Dry-run promotion, worker recovery, FIFO & auto-retry transient detection', async () => {
  const { cookie } = await loginAs('yogi', 'yogi-pass');
  const created = await req('/api/queue', {
    method: 'POST', cookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4', target: 'fb-moodbyte', title: 'Dry Test', dry_run: true }),
  });
  const jobId = created.json.job.id;

  const dryRes = await req('/api/jobs/' + jobId + '/post', { method: 'POST', cookie });
  assert.equal(dryRes.json.job.status, 'dry_run_ok');

  const liveRes = await req('/api/jobs/' + jobId + '/post', { method: 'POST', cookie });
  assert.equal(liveRes.json.job.dry_run, false);
  assert.equal(liveRes.json.job.status, 'failed');
  await req('/api/jobs/' + jobId, { method: 'DELETE', cookie });

  const stuck = addJob({ file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4', target: 'fb-moodbyte', title: 'Stuck Job' }, 'yogi');
  stuck.status = 'posting';
  saveJob(stuck);
  assert.equal(recoverStuckJobs(), 1);
  assert.equal(getJob(stuck.id).status, 'failed');
  await req('/api/jobs/' + stuck.id, { method: 'DELETE', cookie });

  // FIFO order
  const older = addJob({ file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4', target: 'fb-moodbyte', title: 'Older', dry_run: true }, 'yogi');
  older.created_at = '2026-12-01T01:00:00.000Z';
  saveJob(older);
  const newer = addJob({ file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4', target: 'yt-moodbyte', title: 'Newer', dry_run: true }, 'yogi');
  newer.created_at = '2026-12-02T01:00:00.000Z';
  saveJob(newer);
  await workerTick();
  assert.equal(getJob(older.id).status, 'dry_run_ok');
  assert.equal(getJob(newer.id).status, 'queued');
  await req('/api/jobs/' + older.id, { method: 'DELETE', cookie });
  await req('/api/jobs/' + newer.id, { method: 'DELETE', cookie });

  assert.equal(isTransientError('fetch failed: ECONNRESET'), true);
  assert.equal(isTransientError('FB Graph HTTP 503: unavailable'), true);
  assert.equal(isTransientError('file tidak ditemukan'), false);
});

test('6. Multi-target posting, Edit Job & Draft/Approval workflow', async () => {
  const { cookie: jCookie } = await loginAs('jkowi', 'jkowi-pass');
  const { cookie: yCookie } = await loginAs('yogi', 'yogi-pass');

  // Multi-target MoodByte FB + YT sebagai draft
  const multi = await req('/api/queue', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      targets: ['fb-moodbyte', 'yt-moodbyte'],
      title: 'Multi Target Video',
      initial_status: 'draft',
    }),
  });
  assert.equal(multi.status, 201);
  assert.equal(multi.json.jobs.length, 2);
  const fbJobId = multi.json.jobs[0].id;
  const ytJobId = multi.json.jobs[1].id;
  assert.equal(multi.json.jobs[0].status, 'draft');

  // Edit job judul & caption
  const edited = await req('/api/jobs/' + fbJobId, {
    method: 'PATCH', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Judul Sudah Diedit', caption: 'Caption baru' }),
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.job.title, 'Judul Sudah Diedit');

  // Ajukan review owner -> status pending_approval (worker tidak boleh memproses)
  const sub = await req('/api/jobs/' + fbJobId + '/submit-review', { method: 'POST', cookie: jCookie });
  assert.equal(sub.status, 200);
  assert.equal(sub.json.job.status, 'pending_approval');

  // Akun selain yogi/jkowi (mis. vigay) tidak bisa approve job Facebook; non-admin tidak bisa langsung post pending_approval
  const { cookie: vCookie } = await loginAs('vigay', 'vigay-pass');
  assert.equal((await req('/api/jobs/' + fbJobId + '/approve', { method: 'POST', cookie: vCookie })).status, 403);
  assert.equal((await req('/api/jobs/' + fbJobId + '/post', { method: 'POST', cookie: jCookie })).status, 403);

  // Worker tidak memproses pending_approval maupun draft
  await workerTick();
  assert.equal(getJob(fbJobId).status, 'pending_approval');
  assert.equal(getJob(ytJobId).status, 'draft');

  // Owner minta revisi -> kembali ke draft dengan review_note
  const rev = await req('/api/jobs/' + fbJobId + '/request-revision', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: 'Perbaiki hashtag' }),
  });
  assert.equal(rev.status, 200);
  assert.equal(rev.json.job.status, 'draft');
  assert.equal(rev.json.job.review_note, 'Perbaiki hashtag');

  // Ajukan lagi lalu owner setujui -> masuk queued
  await req('/api/jobs/' + fbJobId + '/submit-review', { method: 'POST', cookie: jCookie });
  const app = await req('/api/jobs/' + fbJobId + '/approve', { method: 'POST', cookie: yCookie });
  assert.equal(app.status, 200);
  assert.equal(app.json.job.status, 'queued');

  await req('/api/jobs/' + fbJobId, { method: 'DELETE', cookie: yCookie });
  await req('/api/jobs/' + ytJobId, { method: 'DELETE', cookie: yCookie });
});

test('7. Ruang Diskusi (channels, thread reply, @mention, ref attachment, unread) & notifications', async () => {
  const { cookie: jCookie } = await loginAs('jkowi', 'jkowi-pass');
  const { cookie: yCookie } = await loginAs('yogi', 'yogi-pass');

  const p1 = await req('/api/discussions', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channel: 'moodbyte',
      text: 'Halo @yogi cek video baru ini dong',
      ref: { type: 'video', id: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4', label: 'test-video.mp4' },
    }),
  });
  assert.equal(p1.status, 201);
  assert.deepEqual(p1.json.post.mentions, ['yogi']);
  assert.equal(p1.json.post.ref.type, 'video');

  // Reply thread
  const rep = await req('/api/discussions', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'moodbyte', parent_id: p1.json.post.id, text: 'Oke @jkowi siap!' }),
  });
  assert.equal(rep.status, 201);
  assert.equal(rep.json.post.parent_id, p1.json.post.id);

  // Notifications summary untuk yogi harus menunjukkan unread di #moodbyte >= 1
  const sum1 = await req('/api/notifications/summary', { cookie: yCookie });
  assert.equal(sum1.status, 200);
  assert.ok(sum1.json.unread_by_channel.moodbyte >= 1);
  assert.ok(sum1.json.unread_mentions >= 1);
  assert.ok(Array.isArray(sum1.json.online_users));

  // Tandai #moodbyte sudah dibaca -> unread turun jadi 0
  await req('/api/discussions/moodbyte/read', { method: 'POST', cookie: yCookie });
  const sum2 = await req('/api/notifications/summary', { cookie: yCookie });
  assert.equal(sum2.json.unread_by_channel.moodbyte, 0);

  // Hapus thread
  assert.equal((await req('/api/discussions/' + rep.json.post.id, { method: 'DELETE', cookie: yCookie })).status, 200);
  assert.equal((await req('/api/discussions/' + p1.json.post.id, { method: 'DELETE', cookie: yCookie })).status, 200);
});

test('8. Video metadata, Custom Thumbnail upload (magic bytes) & Caption Templates & Telegram config', async () => {
  const { cookie: yCookie } = await loginAs('yogi', 'yogi-pass');

  // Set video meta
  const vmRes = await req('/api/videos/meta', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4', status: 'ready', note: 'Audio mantap' }),
  });
  assert.equal(vmRes.status, 200);
  assert.equal(vmRes.json.meta.status, 'ready');
  const vmGet = await req('/api/videos/meta', { cookie: yCookie });
  assert.equal(vmGet.json.meta['videos/moodbyte-platformer/2026-12-05-test-video.mp4'].note, 'Audio mantap');

  // Upload thumbnail PNG valid (1x1 transparent PNG)
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const up = await req('/api/thumbnails/upload', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: 'cover.png', data: 'data:image/png;base64,' + pngB64 }),
  });
  assert.equal(up.status, 201);
  assert.ok(up.json.thumbnail.path.startsWith('thumbnails/'));

  // File bukan gambar harus ditolak 400
  const fake = await req('/api/thumbnails/upload', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: 'evil.png', data: Buffer.from('not-an-image-at-all').toString('base64') }),
  });
  assert.equal(fake.status, 400);

  // Preview thumbnail via /api/thumbnails/view
  const viewThumb = await req('/api/thumbnails/view?path=' + encodeURIComponent(up.json.thumbnail.path), { cookie: yCookie });
  assert.equal(viewThumb.status, 200);

  // Shared knowledge + Caption templates
  const kn = await req('/api/office/knowledge', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      templates: { 'yt-askhila': { cta: 'Subscribe Askhila!', hashtags: '#Persib #Koplo' } },
    }),
  });
  assert.equal(kn.status, 200);
  assert.equal(kn.json.knowledge.templates['yt-askhila'].cta, 'Subscribe Askhila!');

  // Telegram settings (simpan ke .env tanpa membocorkan token di GET)
  const tgSet = await req('/api/settings/telegram', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bot_token: '12345:secret-token', chat_id: '-100999' }),
  });
  assert.equal(tgSet.status, 200);
  assert.equal(tgSet.json.configured, true);
  assert.equal(tgSet.json.bot_token, undefined);
});

test('9. Calendar WIB + result.url, Office DM ACK/delete, Tasks blocked->resume & Stream Range', async () => {
  const { cookie: jCookie } = await loginAs('jkowi', 'jkowi-pass');
  const { cookie: yCookie } = await loginAs('yogi', 'yogi-pass');

  // Calendar WIB + URL
  assert.equal(toWibDateStr('2026-12-04T18:30:00.000Z'), '2026-12-05');
  const cj = addJob({ file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4', target: 'yt-moodbyte', title: 'Cal URL' }, 'yogi');
  cj.status = 'posted';
  cj.posted_at = '2026-12-04T18:30:00.000Z';
  cj.result = { post_id: 'abc123', url: 'https://www.youtube.com/shorts/abc123' };
  saveJob(cj);
  const cal = await req('/api/calendar?month=2026-12', { cookie: yCookie });
  const found = cal.json.jobs.find(x => x.id === cj.id);
  assert.equal(found.date, '2026-12-05');
  assert.equal(found.url, 'https://www.youtube.com/shorts/abc123');
  await req('/api/jobs/' + cj.id, { method: 'DELETE', cookie: yCookie });

  // DM unread ACK + delete
  const before = (await req('/api/office/overview', { cookie: yCookie })).json.messages.unread;
  const dm = await req('/api/office/messages', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: 'yogi', type: 'dm', subject: 'Halo', body: 'Tes' }),
  });
  assert.equal((await req('/api/office/overview', { cookie: yCookie })).json.messages.unread, before + 1);
  await req('/api/office/messages/' + dm.json.message.id + '/ack', { method: 'POST', cookie: yCookie });
  assert.equal((await req('/api/office/overview', { cookie: yCookie })).json.messages.unread, before);
  assert.equal((await req('/api/office/messages/' + dm.json.message.id, { method: 'DELETE', cookie: yCookie })).status, 200);

  // Task blocked -> resume -> submit -> review
  const tk = await req('/api/office/tasks', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assigned_to: 'jkowi', type: 'caption', title: 'Task Test' }),
  });
  const tid = tk.json.task.id;
  await req('/api/office/tasks/' + tid + '/claim', { method: 'POST', cookie: jCookie });
  await req('/api/office/tasks/' + tid + '/update', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'blocked', note: 'tunggu' }),
  });
  const resTask = await req('/api/office/tasks/' + tid + '/update', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'in_progress' }),
  });
  assert.equal(resTask.json.task.status, 'in_progress');
  await req('/api/office/tasks/' + tid + '/submit', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ result: 'OK' }),
  });
  assert.equal((await req('/api/office/tasks/' + tid + '/update', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'open' }),
  })).status, 409);
  assert.equal((await req('/api/office/tasks/' + tid + '/review', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'approve' }),
  })).json.task.status, 'completed');

  // Stream Range & Circuit Breaker & Env $ safety
  const vp = '/api/stream?path=' + encodeURIComponent('videos/moodbyte-platformer/2026-12-05-test-video.mp4');
  assert.equal((await req(vp, { cookie: yCookie, headers: { Range: 'bytes=-5' } })).text, 'FGHIJ');
  assert.equal((await req(vp, { cookie: yCookie, headers: { Range: 'bytes=abc' } })).status, 416);

  aiCircuit.fails = 3;
  aiCircuit.trippedAt = Date.now() - (11 * 60 * 1000);
  assert.equal(getAiCircuitStatus().tripped, false);
  aiCircuit.fails = 0;

  updateEnvKey('YT_MOODBYTE_REFRESH_TOKEN', '1//tok$$$&end');
  assert.equal(CFG.YT_MOODBYTE_REFRESH_TOKEN, '1//tok$$$&end');
});

test('10. Agent Bearer Token auth, GET /api/agent/inbox & outbound webhook trigger', async () => {
  const http = require('http');
  const { cookie: yCookie } = await loginAs('yogi', 'yogi-pass');
  const { cookie: jCookie } = await loginAs('jkowi', 'jkowi-pass');

  // Non-owner dilarang kelola token/webhook agen
  assert.equal((await req('/api/settings/agents', { cookie: jCookie })).status, 403);
  assert.equal((await req('/api/settings/agents/jkowi/token', { method: 'POST', cookie: jCookie })).status, 403);

  // Owner buat Bearer token untuk jkowi
  const gen = await req('/api/settings/agents/jkowi/token', { method: 'POST', cookie: yCookie });
  assert.equal(gen.status, 200);
  assert.ok(gen.json.token.startsWith('kh_jkowi_'));
  const bearer = 'Bearer ' + gen.json.token;

  // jkowi akses /api/agent/inbox hanya pakai Authorization: Bearer (tanpa cookie!)
  const inbox1 = await req('/api/agent/inbox', { headers: { Authorization: bearer } });
  assert.equal(inbox1.status, 200);
  assert.equal(inbox1.json.agent, 'jkowi');
  assert.equal(typeof inbox1.json.has_work, 'boolean');

  // Siapkan mock webhook receiver lokal untuk memverifikasi trigger instan
  const received = [];
  const whServer = http.createServer((wreq, wres) => {
    let b = '';
    wreq.on('data', c => { b += c; });
    wreq.on('end', () => {
      try { received.push({ headers: wreq.headers, body: JSON.parse(b) }); } catch (e) {}
      wres.writeHead(200);
      wres.end('ok');
    });
  });
  await new Promise(resolve => whServer.listen(0, '127.0.0.1', resolve));
  const whUrl = 'http://127.0.0.1:' + whServer.address().port + '/trigger';

  try {
    const setWh = await req('/api/settings/agents/jkowi/webhook', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhook_url: whUrl, secret: 'rahasia123' }),
    });
    assert.equal(setWh.status, 200);

    // Tes webhook manual
    const testWh = await req('/api/settings/agents/jkowi/webhook/test', { method: 'POST', cookie: yCookie });
    assert.equal(testWh.status, 200);
    assert.equal(received.length, 1);
    assert.equal(received[0].body.event, 'test');
    assert.equal(received[0].headers['x-kontenhub-secret'], 'rahasia123');

    // Mention @jkowi di diskusi -> harus memicu webhook 'mention' & muncul di /api/agent/inbox
    const post = await req('/api/discussions', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'umum', text: 'Halo @jkowi tolong cek ini' }),
    });
    assert.equal(post.status, 201);
    await new Promise(r => setTimeout(r, 150));
    assert.ok(received.some(x => x.body.event === 'mention' && x.body.agent === 'jkowi'));

    const inbox2 = await req('/api/agent/inbox', { headers: { Authorization: bearer } });
    assert.equal(inbox2.json.has_work, true);
    assert.ok(inbox2.json.counts.unread_mentions >= 1);

    // Bersihkan & cabut token
    await req('/api/discussions/' + post.json.post.id, { method: 'DELETE', cookie: yCookie });
    await req('/api/settings/agents/jkowi/token', { method: 'DELETE', cookie: yCookie });
    const revoked = await req('/api/agent/inbox', { headers: { Authorization: bearer } });
    assert.equal(revoked.status, 401, 'Token yang dicabut harus langsung 401');
  } finally {
    await new Promise(resolve => whServer.close(resolve));
  }
});

test('11. OmniRoute AI Co-Manager (auto-fallback, @ai reply, prep-job, review-job, suggest-reply, daily-brief)', async () => {
  const http = require('http');
  const { cookie: yCookie } = await loginAs('yogi', 'yogi-pass');
  const { cookie: jCookie } = await loginAs('jkowi', 'jkowi-pass');

  // Mock OmniRoute server: primary model returns 503, fallback model succeeds!
  const calls = [];
  const omniMock = http.createServer((oreq, ores) => {
    if (oreq.url === '/v1/models') {
      ores.writeHead(200, { 'Content-Type': 'application/json' });
      return ores.end(JSON.stringify({ data: [{ id: 'broken/primary' }, { id: 'ok/fallback' }] }));
    }
    let b = '';
    oreq.on('data', c => { b += c; });
    oreq.on('end', () => {
      const payload = JSON.parse(b || '{}');
      calls.push(payload.model);
      if (payload.model === 'broken/primary') {
        ores.writeHead(503, { 'Content-Type': 'application/json' });
        return ores.end(JSON.stringify({ error: { message: 'rate limited' } }));
      }
      const sys = (payload.messages && payload.messages[0] && payload.messages[0].content) || '';
      const reply = /JSON/i.test(sys)
        ? '{"title":"Keep Moving Forward","caption":"Never stop climbing! #MoodByte #Motivation","tags":["moodbyte","motivation"]}'
        : 'SIAP TAYANG — konten bagus dan sesuai aturan.';
      ores.writeHead(200, { 'Content-Type': 'application/json' });
      ores.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    });
  });
  await new Promise(resolve => omniMock.listen(0, '127.0.0.1', resolve));
  const prevBase = CFG.OMNIROUTE_BASE_URL;
  CFG.OMNIROUTE_BASE_URL = 'http://127.0.0.1:' + omniMock.address().port + '/v1';

  try {
    // Non-owner dilarang ubah model AI
    assert.equal((await req('/api/settings/ai', {
      method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primary: 'x' }),
    })).status, 403);

    // Owner set primary (sengaja gagal) + fallback (sukses)
    const setAi = await req('/api/settings/ai', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ primary: 'broken/primary', fallback: 'ok/fallback' }),
    });
    assert.equal(setAi.status, 200);
    const getAi = await req('/api/settings/ai?models=1&refresh=1', { cookie: yCookie });
    assert.equal(getAi.json.models.length, 2);

    // 1) AI Prep Job (harus otomatis fallback ke ok/fallback & bikin job pending_approval)
    const prep = await req('/api/ai/prep-job', {
      method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4', target: 'yt-moodbyte' }),
    });
    assert.equal(prep.status, 201);
    assert.equal(prep.json.used_fallback, true);
    assert.equal(prep.json.model, 'ok/fallback');
    assert.equal(prep.json.job.status, 'pending_approval');
    assert.equal(prep.json.job.title, 'Keep Moving Forward');

    // 2) AI Review Job
    const rev = await req('/api/ai/review-job/' + prep.json.job.id, { method: 'POST', cookie: yCookie });
    assert.equal(rev.status, 200);
    assert.match(rev.json.review, /SIAP TAYANG/);
    await req('/api/jobs/' + prep.json.job.id, { method: 'DELETE', cookie: yCookie });

    // 3) AI Suggest Reply
    const sr = await req('/api/ai/suggest-reply', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'moodbyte', video_title: 'Test', comment: 'Awesome video!' }),
    });
    assert.equal(sr.status, 200);
    assert.ok(sr.json.reply.length > 0);

    // 4) AI Daily Brief + post ke #umum
    const br = await req('/api/ai/daily-brief', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ post_to_channel: 'umum' }),
    });
    assert.equal(br.status, 200);
    assert.ok(br.json.posted && br.json.posted.author === 'ai');
    await req('/api/discussions/' + br.json.posted.id, { method: 'DELETE', cookie: yCookie });

    // 5) Mention @ai di diskusi -> otomatis dijawab author 'ai' di thread yang sama
    const disc = await req('/api/discussions', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'moodbyte', text: 'Halo @ai bantu evaluasi minggu ini' }),
    });
    assert.equal(disc.status, 201);
    assert.equal(disc.json.ai_triggered, true);
    await new Promise(r => setTimeout(r, 200));
    const feed = await req('/api/discussions?channel=moodbyte', { cookie: yCookie });
    const aiReply = feed.json.posts.find(p => p.parent_id === disc.json.post.id && p.author === 'ai');
    assert.ok(aiReply, 'Otak AI harus otomatis membalas di thread yang sama');
    await req('/api/discussions/' + aiReply.id, { method: 'DELETE', cookie: yCookie });
    await req('/api/discussions/' + disc.json.post.id, { method: 'DELETE', cookie: yCookie });
  } finally {
    CFG.OMNIROUTE_BASE_URL = prevBase;
    await new Promise(resolve => omniMock.close(resolve));
  }
});

test('12. Telegram Approve/Reject callbacks & Slot Picker + Collision 409 + Similar Theme Warning', async () => {
  const { cookie: yCookie } = await loginAs('yogi', 'yogi-pass');
  const { cookie: vCookie } = await loginAs('vigay', 'vigay-pass');

  // Set authorized Telegram Chat ID untuk uji callback
  CFG.TELEGRAM_CHAT_ID = '999888777';
  const apiCalls = [];
  const mockTgApi = async (method, payload) => { apiCalls.push({ method, payload }); return { ok: true }; };

  // Buat 2 video terpisah untuk tes slot + tema mirip
  fs.writeFileSync(path.join(VID_DIR, '2026-12-06-steady-ice.mp4'), Buffer.from('0123456789'));
  fs.writeFileSync(path.join(VID_DIR, '2026-12-06-frozen-lake.mp4'), Buffer.from('0123456789'));

  // 1) Slot picker yt-moodbyte harus punya cadence 00:00 & 07:00 WIB
  const ns1 = await req('/api/schedule/next-slots?target=yt-moodbyte&count=6', { cookie: vCookie });
  assert.equal(ns1.status, 200);
  assert.deepEqual(ns1.json.slots_wib, ['00:00', '07:00']);
  assert.ok(ns1.json.next_free_slot && ns1.json.next_free_slot.iso);
  const slot1 = ns1.json.slots[0].iso;
  const slot2 = ns1.json.slots[1].iso;

  // 2) Buat job 1 ("Steady Steps Cross the Ice") di slot1 sebagai pending_approval
  const j1 = await req('/api/queue', {
    method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-06-steady-ice.mp4',
      target: 'yt-moodbyte',
      title: 'Steady Steps Cross the Ice',
      scheduled_at: slot1,
      initial_status: 'pending_approval',
    }),
  });
  assert.equal(j1.status, 201);
  const j1Id = j1.json.job.id;
  assert.equal(j1.json.job.privacyStatus, 'public', 'Default privacy YT harus public');

  // 3) Coba buat job 2 di slot1 yang sama -> harus ditolak 409 slot bentrok!
  const conflict = await req('/api/queue', {
    method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-06-frozen-lake.mp4',
      target: 'yt-moodbyte',
      title: 'The Frozen Lake',
      scheduled_at: slot1,
      initial_status: 'pending_approval',
    }),
  });
  assert.equal(conflict.status, 409, 'Slot terisi harus ditolak 409');
  assert.ok(conflict.json.suggested_slot, '409 harus menyertakan suggested_slot');

  // 4) Buat job 2 ("The Frozen Lake") di slot2 -> lolos 201 tapi HARUS muncul peringatan tema mirip (ice_winter)!
  const j2 = await req('/api/queue', {
    method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-06-frozen-lake.mp4',
      target: 'yt-moodbyte',
      title: 'The Frozen Lake',
      scheduled_at: slot2,
      initial_status: 'pending_approval',
    }),
  });
  assert.equal(j2.status, 201);
  const j2Id = j2.json.job.id;
  assert.ok(j2.json.warnings && j2.json.warnings.length >= 1, 'Harus ada peringatan tema mirip untuk Ice vs Frozen');
  assert.ok(j2.json.warnings[0].matched_themes.includes('ice_winter'));

  // 5) Callback Telegram dari chat_id asing -> HARUS ditolak!
  const unauth = await handleTelegramUpdate({
    callback_query: {
      id: 'cb-bad',
      data: 'approve:' + j1Id,
      message: { chat: { id: 111222333 }, message_id: 10, text: 'Minta Approval' },
    },
  }, mockTgApi);
  assert.equal(unauth.unauthorized, true);
  assert.equal(getJob(j1Id).status, 'pending_approval', 'Job tidak boleh berubah dari chat asing');

  // 6) Callback Telegram Approve dari chat_id Yogi -> status berubah jadi queued!
  const okApp = await handleTelegramUpdate({
    callback_query: {
      id: 'cb-ok',
      data: 'approve:' + j1Id,
      message: { chat: { id: 999888777 }, message_id: 11, text: 'Minta Approval' },
    },
  }, mockTgApi);
  assert.equal(okApp.action, 'approve');
  assert.equal(getJob(j1Id).status, 'queued');
  assert.equal(getJob(j1Id).approved_via, 'telegram');

  // 7) Callback Telegram Reject dari chat_id Yogi -> status berubah jadi draft + review_note!
  const okRej = await handleTelegramUpdate({
    callback_query: {
      id: 'cb-rej',
      data: 'reject:' + j2Id,
      message: { chat: { id: 999888777 }, message_id: 12, text: 'Minta Approval' },
    },
  }, mockTgApi);
  assert.equal(okRej.action, 'reject');
  assert.equal(getJob(j2Id).status, 'draft');
  assert.ok(getJob(j2Id).review_note);

  // 8) Perintah teks /revisi <id> <catatan> dari chat_id Yogi
  const cmdRev = await handleTelegramUpdate({
    message: { chat: { id: 999888777 }, text: '/revisi ' + j2Id + ' Geser tema 3 hari lagi' },
  }, mockTgApi);
  assert.equal(cmdRev.action, 'revisi_cmd');
  assert.equal(getJob(j2Id).review_note, 'Geser tema 3 hari lagi');

  // Cleanup
  await req('/api/jobs/' + j1Id, { method: 'DELETE', cookie: yCookie });
  await req('/api/jobs/' + j2Id, { method: 'DELETE', cookie: yCookie });
});

test('13. NAS Thumbnail path, Destination Rules per channel & Post-Posting Verification', async () => {
  const { cookie: yCookie } = await loginAs('yogi', 'yogi-pass');
  const { cookie: vCookie } = await loginAs('vigay', 'vigay-pass');

  // 1) Thumbnail di NAS folder videos/ harus terdeteksi di GET /api/thumbnails & diterima di POST /api/queue
  const jpgHeader = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 0x4A, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]);
  fs.writeFileSync(path.join(VID_DIR, 'askhila-cover.jpg'), jpgHeader);
  const thumbs = await req('/api/thumbnails', { cookie: vCookie });
  assert.equal(thumbs.status, 200);
  assert.ok(thumbs.json.thumbnails.some(t => t.path === 'videos/moodbyte-platformer/askhila-cover.jpg'));

  const ytJob = await req('/api/queue', {
    method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'yt-askhila',
      title: 'Persib Juara Koplo',
      thumbnail: 'videos/moodbyte-platformer/askhila-cover.jpg',
      initial_status: 'draft',
    }),
  });
  assert.equal(ytJob.status, 201);
  assert.equal(ytJob.json.job.thumbnail, 'videos/moodbyte-platformer/askhila-cover.jpg');
  assert.equal(ytJob.json.job.privacyStatus, 'public');
  assert.equal(ytJob.json.job.isShort, false);
  await req('/api/jobs/' + ytJob.json.job.id, { method: 'DELETE', cookie: yCookie });

  // 2) Rule per destinasi (read + owner-only update)
  const rulesRes = await req('/api/destinations/rules', { cookie: vCookie });
  assert.equal(rulesRes.status, 200);
  assert.equal(rulesRes.json.rules['yt-moodbyte'].language, 'en');
  assert.deepEqual(rulesRes.json.rules['yt-moodbyte'].slots_wib, ['00:00', '07:00']);
  assert.equal(rulesRes.json.rules['fb-moodbyte'].language, 'en');
  assert.equal(rulesRes.json.rules['yt-askhila'].language, 'id');
  assert.deepEqual(rulesRes.json.rules['yt-askhila'].slots_wib, ['19:00']);

  // Non-owner dilarang ubah rule destinasi
  assert.equal((await req('/api/destinations/yt-askhila/rules', {
    method: 'PUT', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slots_wib: ['20:00'] }),
  })).status, 403);

  // Owner ubah rule destinasi -> tersimpan & sinkron
  const updRule = await req('/api/destinations/yt-askhila/rules', {
    method: 'PUT', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slots_wib: ['19:00', '21:00'], cta: 'Subscribe Askhila Media sekarang!' }),
  });
  assert.equal(updRule.status, 200);
  assert.deepEqual(updRule.json.rule.slots_wib, ['19:00', '21:00']);
  assert.equal(updRule.json.rule.cta, 'Subscribe Askhila Media sekarang!');

  // 3) Verifikasi pasca-posting YouTube: cocok (ok=true) vs menyimpang privacy (ok=false)
  const origFetch = global.fetch;
  CFG.YT_CLIENT_ID = 'test-cid';
  CFG.YT_CLIENT_SECRET = 'test-csec';
  CFG.YT_MOODBYTE_REFRESH_TOKEN = 'test-ref';
  try {
    global.fetch = async (url) => {
      if (String(url).includes('oauth2.googleapis.com')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
      }
      return {
        ok: true, status: 200,
        json: async () => ({ items: [{ id: 'vid1', snippet: { title: 'My Title' }, status: { privacyStatus: 'public' } }] }),
      };
    };
    const vOk = await verifyYouTubePost('vid1', 'moodbyte', { title: 'My Title', privacyStatus: 'public' });
    assert.equal(vOk.ok, true);
    assert.equal(vOk.checks.privacy_ok, true);
    assert.equal(vOk.checks.title_ok, true);

    // Simulasi penyimpangan: privacy aktual ternyata unlisted, padahal diharapkan public
    global.fetch = async (url) => {
      if (String(url).includes('oauth2.googleapis.com')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
      }
      return {
        ok: true, status: 200,
        json: async () => ({ items: [{ id: 'vid1', snippet: { title: 'My Title' }, status: { privacyStatus: 'unlisted' } }] }),
      };
    };
    const vBad = await verifyYouTubePost('vid1', 'moodbyte', { title: 'My Title', privacyStatus: 'public' });
    assert.equal(vBad.ok, false);
    assert.equal(vBad.checks.privacy_ok, false);
    assert.ok(vBad.issues.some(x => /privacy tidak sesuai/i.test(x)));
  } finally {
    global.fetch = origFetch;
  }
});

test('14. Dynamic FB Page & YT Channel, Dynamic Agents, Detail Recaps & Dynamic Chat Channels', async () => {
  const { cookie: yCookie } = await loginAs('yogi', 'yogi-pass');
  const { cookie: jCookie } = await loginAs('jkowi', 'jkowi-pass');

  // Non-owner dilarang tambah Page/Channel, Agen, atau Channel diskusi
  assert.equal((await req('/api/destinations', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'facebook', slug: 'hack', name: 'Hack', page_id: '123456' }),
  })).status, 403);
  assert.equal((await req('/api/agents', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'hacker', password: 'secret' }),
  })).status, 403);
  assert.equal((await req('/api/discussions/channels', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'rahasia' }),
  })).status, 403);

  // 1) Tambah FB Page baru: Kisah Nusantara
  const addFb = await req('/api/destinations', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      platform: 'facebook',
      slug: 'kisah-nusantara',
      name: 'Facebook — Kisah Nusantara',
      page_id: '987654321012345',
      token: 'EAA_DUMMY_NUSANTARA_TOKEN',
      owner_agent: 'jkowi',
      language: 'id',
      slots_wib: ['19:00'],
      cta: 'Follow Kisah Nusantara!',
      hashtags: '#KisahNusantara #Sejarah',
      description: 'Page cerita sejarah Nusantara.',
    }),
  });
  assert.equal(addFb.status, 201);
  assert.equal(addFb.json.destination.id, 'fb-kisah-nusantara');
  assert.equal(addFb.json.destination.has_token, true);
  assert.equal(addFb.json.destination.token, undefined, 'Token rahasia tidak boleh bocor di respons');

  // 2) Tambah YT Channel baru: Kisah Nusantara YT + cek URL OAuth dinamis
  const addYt = await req('/api/destinations', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      platform: 'youtube',
      slug: 'kisah-nusantara',
      name: 'YouTube — Kisah Nusantara',
      owner_agent: 'vigay',
      language: 'id',
      slots_wib: ['20:00'],
    }),
  });
  assert.equal(addYt.status, 201);
  assert.equal(addYt.json.destination.id, 'yt-kisah-nusantara');
  const ytUrl = await req('/api/analytics/yt-auth-url?channel=yt-kisah-nusantara', { cookie: yCookie });
  assert.equal(ytUrl.status, 200);
  assert.ok(ytUrl.json.url.includes('state=yt-kisah-nusantara'));

  // 3) Buat job di destinasi baru & cek Rekap Detail Destinasi
  const nj = await req('/api/queue', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'fb-kisah-nusantara',
      title: 'Majapahit Episode 1',
      initial_status: 'pending_approval',
    }),
  });
  assert.equal(nj.status, 201);

  const det = await req('/api/destinations/fb-kisah-nusantara/detail', { cookie: yCookie });
  assert.equal(det.status, 200);
  assert.equal(det.json.destination.cta, 'Follow Kisah Nusantara!');
  assert.equal(det.json.stats.pending_approval_count, 1);
  assert.equal(det.json.queue_jobs.length, 1);
  assert.ok(det.json.next_slots && det.json.next_slots.slots.length > 0);

  // Update CTA & arsipkan via PATCH
  const updDest = await req('/api/destinations/fb-kisah-nusantara', {
    method: 'PATCH', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cta: 'Ikuti Kisah Nusantara setiap hari!', active: false }),
  });
  assert.equal(updDest.status, 200);
  assert.equal(updDest.json.destination.active, false);
  await req('/api/jobs/' + nj.json.job.id, { method: 'DELETE', cookie: yCookie });

  // 4) Tambah Agen baru ('analis') + login + Bearer token + @mention + Rekap Detail + Disable
  const addAg = await req('/api/agents', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'analis',
      display_name: 'Analis Konten',
      role: 'analyst',
      description: 'QC video dan baca analitik.',
      password: 'analis-pass',
      generate_token: true,
    }),
  });
  assert.equal(addAg.status, 201);
  assert.ok(addAg.json.token && addAg.json.token.startsWith('kh_analis_'));

  // Login & Bearer auth untuk agen baru
  const aLogin = await loginAs('analis', 'analis-pass');
  assert.equal(aLogin.res.status, 200);
  const aInbox = await req('/api/agent/inbox', { headers: { Authorization: 'Bearer ' + addAg.json.token } });
  assert.equal(aInbox.status, 200);
  assert.equal(aInbox.json.agent, 'analis');

  // Tambah channel diskusi baru '#kisah-nusantara' & mention @analis
  const addCh = await req('/api/discussions/channels', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'kisah-nusantara' }),
  });
  assert.equal(addCh.status, 201);
  assert.ok(addCh.json.channels.includes('kisah-nusantara'));

  const chatMsg = await req('/api/discussions', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'kisah-nusantara', text: 'Halo @analis cek channel baru ini' }),
  });
  assert.equal(chatMsg.status, 201);
  assert.ok(chatMsg.json.post.mentions.includes('analis'), 'Agen baru harus otomatis dikenali di @mention');
  await req('/api/discussions/' + chatMsg.json.post.id, { method: 'DELETE', cookie: yCookie });

  // Rekap detail agen
  const agDet = await req('/api/agents/analis/detail', { cookie: yCookie });
  assert.equal(agDet.status, 200);
  assert.equal(agDet.json.agent.role, 'analyst');
  assert.equal(agDet.json.agent.has_token, true);
  assert.ok(agDet.json.stats && typeof agDet.json.stats.ai_quota === 'number');

  // Nonaktifkan agen -> login & Bearer langsung ditolak 401
  const dis = await req('/api/agents/analis', {
    method: 'PATCH', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ disabled: true }),
  });
  assert.equal(dis.status, 200);
  assert.equal((await loginAs('analis', 'analis-pass')).res.status, 401);
  assert.equal((await req('/api/agent/inbox', { headers: { Authorization: 'Bearer ' + addAg.json.token } })).status, 401);
});

test('15. Delegated Approval (Self-Approve toggle), AI Schedule, Content Bank, Morning Brief, AI Copy & Thumbnail', async () => {
  const yCookie = (await loginAs('yogi', 'yogi-pass')).cookie;
  const jCookie = (await loginAs('jkowi', 'jkowi-pass')).cookie;
  const vCookie = (await loginAs('vigay', 'vigay-pass')).cookie;

  // Pastikan permission default jkowi: can_approve=true, allow_self_approve=false; vigay: false/false
  const jMe = await req('/api/auth/me', { cookie: jCookie });
  assert.equal(jMe.json.can_approve, true);
  assert.equal(jMe.json.allow_self_approve, false);
  const vMe = await req('/api/auth/me', { cookie: vCookie });
  assert.equal(vMe.json.can_approve, false);

  // 1) Vigay ajukan job pending_approval -> muncul di inbox jkowi (pending_approvals + has_work=true)
  const vJob = await req('/api/queue', {
    method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'fb-moodbyte',
      title: 'Vigay FB Draft for Jkowi Review',
      caption: 'Draft awal',
      initial_status: 'pending_approval',
    }),
  });
  assert.equal(vJob.status, 201);
  const vJobId = vJob.json.job.id;

  const jInbox = await req('/api/agent/inbox', { cookie: jCookie });
  assert.equal(jInbox.status, 200);
  assert.equal(jInbox.json.has_work, true);
  assert.ok(jInbox.json.counts.pending_approvals >= 1, 'Jkowi harus menerima pending_approvals di inbox');
  assert.ok(jInbox.json.pending_approvals.some(j => j.id === vJobId));

  // Vigay tidak boleh approve job (can_approve=false)
  assert.equal((await req('/api/jobs/' + vJobId + '/approve', { method: 'POST', cookie: vCookie })).status, 403);

  // Jkowi boleh minta revisi & edit & approve job milik Vigay
  const jRev = await req('/api/jobs/' + vJobId + '/request-revision', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: 'Perkuat opening hook Page FB' }),
  });
  assert.equal(jRev.status, 200);
  assert.equal(jRev.json.job.status, 'draft');
  assert.equal(jRev.json.job.reviewed_by, 'jkowi');

  await req('/api/jobs/' + vJobId + '/submit-review', { method: 'POST', cookie: vCookie });
  const jApp = await req('/api/jobs/' + vJobId + '/approve', { method: 'POST', cookie: jCookie });
  assert.equal(jApp.status, 200);
  assert.equal(jApp.json.job.status, 'queued');
  assert.equal(jApp.json.job.approved_by, 'jkowi');
  await req('/api/jobs/' + vJobId, { method: 'DELETE', cookie: yCookie });

  // 2) Self-approve toggle di menu Tim & Agen (diuji pada target YouTube)
  const jOwnJob = await req('/api/queue', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'yt-moodbyte',
      title: 'Jkowi Own YT Job Self-Approve Test',
      initial_status: 'pending_approval',
    }),
  });
  assert.equal(jOwnJob.status, 201);
  const jOwnId = jOwnJob.json.job.id;
  // Saat allow_self_approve=false -> 403
  assert.equal((await req('/api/jobs/' + jOwnId + '/approve', { method: 'POST', cookie: jCookie })).status, 403);
  // Owner aktifkan full approval (allow_self_approve=true)
  const enSelf = await req('/api/agents/jkowi', {
    method: 'PATCH', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ can_approve: true, allow_self_approve: true }),
  });
  assert.equal(enSelf.status, 200);
  assert.equal(enSelf.json.agent.allow_self_approve, true);
  // Sekarang Jkowi boleh self-approve!
  const jSelfOk = await req('/api/jobs/' + jOwnId + '/approve', { method: 'POST', cookie: jCookie });
  assert.equal(jSelfOk.status, 200);
  assert.equal(jSelfOk.json.job.approved_by, 'jkowi');
  await req('/api/jobs/' + jOwnId, { method: 'DELETE', cookie: yCookie });
  // Kembalikan jkowi ke mode default can_approve=true, allow_self_approve=false
  await req('/api/agents/jkowi', {
    method: 'PATCH', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ can_approve: true, allow_self_approve: false }),
  });

  // 3) Pengaturan Jadwal Briefing Pagi Otomatis (custom jam WIB, owner-only)
  assert.equal((await req('/api/settings/ai-schedule', {
    method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ morning_brief_time: '08:15' }),
  })).status, 403);

  const setSched = await req('/api/settings/ai-schedule', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ morning_brief_enabled: true, morning_brief_time: '06:45', morning_brief_channel: 'umum', include_research: true }),
  });
  assert.equal(setSched.status, 200);
  assert.equal(setSched.json.schedule.morning_brief_time, '06:45');
  const getSched = await req('/api/settings/ai-schedule', { cookie: yCookie });
  assert.equal(getSched.status, 200);
  assert.equal(getSched.json.schedule.morning_brief_time, '06:45');

  // 4) Mock OmniRoute Server untuk Riset Bank Konten, Morning Brief #umum, AI Copy, dan AI Thumbnail
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const mockAi = require('http').createServer((mreq, mres) => {
    let raw = '';
    mreq.on('data', c => { raw += c; });
    mreq.on('end', () => {
      if (mreq.url === '/v1/images/generations') {
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({ data: [{ b64_json: pngB64 }] }));
      }
      const b = JSON.parse(raw || '{}');
      const sys = (b.messages && b.messages[0] && b.messages[0].content) || '';
      let content = 'Briefing pagi @jkowi dan @vigay: cek stok video dan ide Bank Konten hari ini.';
      if (sys.includes('Briefing Pagi')) {
        content = '☀️ Briefing pagi untuk @jkowi dan @vigay: cek stok video NAS & Bank Konten hari ini.';
      } else if (sys.includes('Riset Konten')) {
        content = JSON.stringify({
          ideas: [
            { target: 'fb-moodbyte', title: 'Never Give Up at the Last Jump', hook: 'ONE MORE JUMP', angle: 'Cerita karakter platformer retro jatuh 3x sebelum berhasil melompat tebing terakhir tanpa dialog.', why_trending: 'Tema resilience sedang ramai di Google Trends US.', source_name: 'Google Trends US: Marathon', source_url: 'https://trends.google.com/trending/rss?geo=US', research_date: '2026-12-07', data_date: '2026-12-07' },
            { target: 'yt-askhila', title: 'Analisis Lini Tengah Persib Bandung Jelang Laga Berikutnya', hook: 'MAUNG BANDUNG SOLID', angle: 'Bedah pola transisi bertahan ke menyerang lini tengah Persib Bandung dengan animasi maskot blob.', why_trending: 'Kemenangan tandang Persib 3-1 ramai dibahas Bobotoh.', source_name: 'detikSport', source_url: 'https://sport.detik.com/persib', research_date: '2026-12-07', data_date: '2026-12-07' },
          ],
        });
      } else if (sys.includes('copywriter')) {
        content = JSON.stringify({
          title: 'Keep Climbing Even When Tired',
          description: 'Every small step counts when the ledge feels impossible.',
          cta: 'Follow MoodByte for daily motivation!',
          hashtags: '#MoodByte #Motivation #Retro',
          full_caption: 'Every small step counts when the ledge feels impossible.\n\nFollow MoodByte for daily motivation!\n\n#MoodByte #Motivation #Retro',
          hook_text: 'NEVER QUIT NOW',
        });
      } else if (sys.includes('desainer thumbnail')) {
        content = JSON.stringify({ hook_text: 'LAST JUMP WINS', image_prompt: 'Retro pixel platformer hero leaping over canyon sunset, cinematic' });
      }
      mres.writeHead(200, { 'Content-Type': 'application/json' });
      mres.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise(resolve => mockAi.listen(0, '127.0.0.1', resolve));
  const aiPort = mockAi.address().port;
  const prevBase = CFG.OMNIROUTE_BASE_URL;
  const prevKey = CFG.OMNIROUTE_API_KEY;
  CFG.OMNIROUTE_BASE_URL = 'http://127.0.0.1:' + aiPort + '/v1';
  CFG.OMNIROUTE_API_KEY = 'mock-key';

  try {
    // 4a) Riset Bank Konten -> tersimpan (idea) -> to-task ditolak 409 sebelum approved -> approve -> to-task 201 (status: task)
    const resCb = await req('/api/content-bank/research', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: 2, persibFacts: null }),
    });
    assert.equal(resCb.status, 200);
    assert.ok(resCb.json.saved.length >= 2);
    const ideaId = resCb.json.saved[0].id;

    // Sebelum approved -> 409
    assert.equal((await req('/api/content-bank/' + ideaId + '/to-task', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assigned_to: 'vigay' }),
    })).status, 409);

    // Approve ide dulu -> status approved
    const appIdea = await req('/api/content-bank/' + ideaId + '/approve', { method: 'POST', cookie: yCookie });
    assert.equal(appIdea.status, 200);
    assert.equal(appIdea.json.item.status, 'approved');

    const toTask = await req('/api/content-bank/' + ideaId + '/to-task', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assigned_to: 'vigay' }),
    });
    assert.equal(toTask.status, 201);
    assert.equal(toTask.json.task.assigned_to, 'vigay');
    assert.equal(toTask.json.item.status, 'task');

    // 4b) Morning Brief -> diposting ke #umum sebagai 'ai' & mention @jkowi/@vigay tercatat
    const mb = await req('/api/ai/morning-brief', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ post_to_channel: true, include_research: false, notify_telegram: false }),
    });
    assert.equal(mb.status, 200);
    assert.ok(mb.json.posted && mb.json.posted.channel === 'umum');
    assert.equal(mb.json.posted.author, 'ai');
    assert.ok(mb.json.posted.mentions.includes('jkowi'), 'Morning brief AI harus mencatat mention @jkowi');
    assert.ok(mb.json.posted.mentions.includes('vigay'), 'Morning brief AI harus mencatat mention @vigay');

    // 4c) AI Copy Generator untuk Page FB sebelum post
    const cp = await req('/api/ai/generate-copy', {
      method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'fb-moodbyte', file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4', brief: 'Hook kuat untuk Facebook Page' }),
    });
    assert.equal(cp.status, 200);
    assert.ok(cp.json.full_caption.includes('#MoodByte'));
    assert.equal(cp.json.hook_text, 'NEVER QUIT NOW');

    // 4d) AI Thumbnail Generator (mode ai_image via mock OmniRoute) -> file tersimpan & bisa diakses
    const th = await req('/api/ai/generate-thumbnail', {
      method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'yt-moodbyte', title: 'Keep Climbing', mode: 'ai_image' }),
    });
    assert.equal(th.status, 200);
    assert.ok(th.json.thumbnail_path.startsWith('thumbnails/ai-thumb-'));
    const thFetch = await req(th.json.preview_url, { cookie: vCookie });
    assert.equal(thFetch.status, 200);
  } finally {
    CFG.OMNIROUTE_BASE_URL = prevBase;
    CFG.OMNIROUTE_API_KEY = prevKey;
    mockAi.close();
  }
});

test('16. Full Access Admin Control for Delegated Agent + Anti-Lockout Owner Guard', async () => {
  const yCookie = (await loginAs('yogi', 'yogi-pass')).cookie;
  const jCookie = (await loginAs('jkowi', 'jkowi-pass')).cookie;

  // Sebelum full_access aktif -> jkowi ditolak 403 di endpoint admin/pengaturan
  assert.equal((await req('/api/settings/ai-schedule', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ morning_brief_time: '08:00' }),
  })).status, 403);
  assert.equal((await req('/api/settings/agents', { cookie: jCookie })).status, 403);
  assert.equal((await req('/api/discussions/channels', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'admin-jkowi' }),
  })).status, 403);

  // Owner (yogi) beri full_access=true ke jkowi
  const grant = await req('/api/agents/jkowi', {
    method: 'PATCH', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ full_access: true }),
  });
  assert.equal(grant.status, 200);
  assert.equal(grant.json.agent.full_access, true);
  assert.equal(grant.json.agent.can_approve, true);
  assert.equal(grant.json.agent.allow_self_approve, true);

  const jMe = await req('/api/auth/me', { cookie: jCookie });
  assert.equal(jMe.json.full_access, true);

  // Sekarang jkowi bisa kontrol SEMUA pengaturan & operasional KontenHub
  assert.equal((await req('/api/settings/ai-schedule', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ morning_brief_time: '08:00' }),
  })).status, 200);
  assert.equal((await req('/api/settings/ai', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ primary: 'agy/gemini-3.5-flash-lite', fallback: 'auto/gemini' }),
  })).status, 200);
  assert.equal((await req('/api/office/knowledge', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules: ['Aturan diperbarui oleh agen full akses'] }),
  })).status, 200);
  assert.equal((await req('/api/discussions/channels', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'admin-jkowi' }),
  })).status, 201);
  assert.equal((await req('/api/settings/agents', { cookie: jCookie })).status, 200);
  assert.equal((await req('/api/settings/agents/vigay/token', { method: 'POST', cookie: jCookie })).status, 200);
  assert.equal((await req('/api/destinations/fb-moodbyte', {
    method: 'PATCH', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notes: 'Diperbarui oleh jkowi full akses' }),
  })).status, 200);

  // Anti-Lockout Guard: agen full_access tetap TIDAK boleh mengubah/disable/rotasi token akun owner utama (yogi)
  assert.equal((await req('/api/agents/yogi', {
    method: 'PATCH', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ disabled: true }),
  })).status, 403);
  assert.equal((await req('/api/settings/agents/yogi/token', { method: 'POST', cookie: jCookie })).status, 403);

  // Owner cabut kembali full_access -> jkowi kembali 403 pada pengaturan admin
  const revoke = await req('/api/agents/jkowi', {
    method: 'PATCH', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ full_access: false, can_approve: true, allow_self_approve: false }),
  });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.json.agent.full_access, false);
  assert.equal((await req('/api/settings/agents', { cookie: jCookie })).status, 403);
});

test('17. Content Bank Quality Gate (7 Syarat: Cek Fakta Persib, Sumber, Confidence, Brand, Anti-Duplikat, Clickbait)', async () => {
  const { parseILeagueStandingsHtml } = require('./lib/content-gate');
  const yCookie = (await loginAs('yogi', 'yogi-pass')).cookie;

  // Unit test parser HTML klasemen I.League
  const sampleHtml = '<table><tr><td>5</td><td>PERSIB BANDUNG</td><td>12</td><td>7</td><td>1</td><td>4</td><td>20</td><td>12</td><td>8</td><td>22</td><td>W L W W W</td><td>12 Des 2026</td></tr></table>';
  const parsedSt = parseILeagueStandingsHtml(sampleHtml, 'https://www.ileague.id/table/index/BRI_SUPER_LEAGUE_2026-27');
  assert.equal(parsedSt.rank, 5);
  assert.equal(parsedSt.played, 12);
  assert.equal(parsedSt.points, 22);
  assert.equal(parsedSt.second_half_start, 18);

  const mockPersibFacts = {
    data_date: '2026-12-07',
    standings: parsedSt,
    news: [{ title: 'Persebaya vs Persib 1-3, Maung Bandung naik ke posisi 5 klasemen', source: 'ANTARA', url: 'https://antaranews.com/persib', date: '2026-12-06' }],
    available: true,
  };

  // 1) Fakta salah: klaim "Puncak Klasemen" saat Persib #5 -> ditolak otomatis (422, status=rejected, fact_status=false)
  const badRank = await req('/api/content-bank', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'yt-askhila',
      title: 'Analisis Taktik Persib Bandung: Menjaga Konsistensi Puncak Klasemen Liga 1',
      hook: 'MAUNG DI PUNCAK',
      angle: 'Membahas strategi Persib mempertahankan puncak klasemen sepanjang musim ini.',
      source_name: 'I.League BRI Super League',
      source_url: 'https://www.ileague.id/table/index/BRI_SUPER_LEAGUE_2026-27',
      research_date: '2026-12-07',
      persibFacts: mockPersibFacts,
    }),
  });
  assert.equal(badRank.status, 422);
  assert.equal(badRank.json.item.status, 'rejected');
  assert.equal(badRank.json.item.fact_status, 'false');
  assert.ok(badRank.json.item.reject_reason.includes('#5'));

  // 2) Fakta salah: klaim "Putaran Kedua" saat Persib baru main 12 laga (< 18) -> ditolak otomatis (422)
  const badHalf = await req('/api/content-bank', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'yt-askhila',
      title: 'Analisis Taktik Persib: Mengapa Lini Tengah Makin Solid di Putaran Kedua',
      hook: 'LINI TENGAH SOLID',
      angle: 'Bedah peran gelandang Persib Bandung yang tampil konsisten di putaran kedua liga.',
      source_name: 'I.League BRI Super League',
      research_date: '2026-12-07',
      persibFacts: mockPersibFacts,
    }),
  });
  assert.equal(badHalf.status, 422);
  assert.ok(badHalf.json.item.reject_reason.includes('12 laga'));

  // 3) Tema terlarang brand Askhila ("dangdut koplo") & nama kompetisi salah ("AFC Champions League" tanpa "Two") -> 422
  const badBrand = await req('/api/content-bank', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'yt-askhila',
      title: 'Lagu Dangdut Koplo Persib untuk Semangat Bobotoh',
      hook: 'KOPLO PERSIB',
      angle: 'Kumpulan lagu koplo penyemangat jelang pertandingan Persib Bandung di kandang.',
      source_name: 'detikSport',
      research_date: '2026-12-07',
      persibFacts: mockPersibFacts,
    }),
  });
  assert.equal(badBrand.status, 422);

  const badAcl = await req('/api/content-bank', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'yt-askhila',
      title: 'Peluang Persib Bandung Lolos Fase Grup AFC Champions League Musim Ini',
      hook: 'MISI ASIA PERSIB',
      angle: 'Analisis peluang Maung Bandung melaju ke babak gugur kompetisi Asia.',
      source_name: 'ANTARA News',
      research_date: '2026-12-07',
      persibFacts: mockPersibFacts,
    }),
  });
  assert.equal(badAcl.status, 422);
  assert.ok(badAcl.json.item.reject_reason.includes('AFC Champions League Two'));

  // 4) Clickbait generik terlarang ("Bikin Emosi") -> ditolak otomatis (422)
  const badClickbait = await req('/api/content-bank', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'yt-askhila',
      title: 'Keputusan Wasit Laga Persib yang Bikin Emosi Bobotoh',
      hook: 'AUTO NANGIS',
      angle: 'Mengulas kontroversi keputusan wasit pada pertandingan terakhir Persib Bandung.',
      source_name: 'detikSport',
      research_date: '2026-12-07',
      persibFacts: mockPersibFacts,
    }),
  });
  assert.equal(badClickbait.status, 422);

  // 5) Sumber generik ("tren pencarian tinggi") -> confidence rendah & TIDAK bisa langsung jadi task
  const weakSrc = await req('/api/content-bank', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'fb-moodbyte',
      title: 'Silent Steps Across Broken Bridges',
      hook: 'KEEP WALKING',
      angle: 'Retro pixel character crosses collapsing pixel bridge step by step using tense ambient SFX without dialog.',
      source_name: 'tren pencarian tinggi',
      research_date: '2026-12-07',
    }),
  });
  assert.equal(weakSrc.status, 201);
  assert.equal(weakSrc.json.item.confidence, 'rendah');
  assert.equal(weakSrc.json.item.source_valid, false);
  // Tidak bisa langsung to-task (409)
  assert.equal((await req('/api/content-bank/' + weakSrc.json.item.id + '/to-task', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assigned_to: 'vigay' }),
  })).status, 409);

  // 6) Klaim faktual tak terverifikasi (skor tidak ada di data live) -> status=unverified & disembunyikan dari daftar default
  const unv = await req('/api/content-bank', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'yt-askhila',
      title: 'Bedah Kemenangan Persib 5-0 atas Lawan Tangguh Pekan Ini',
      hook: 'PESTA GOL PERSIB',
      angle: 'Mengulas lima gol Persib Bandung dan efektivitas serangan balik sayap kanan.',
      source_name: 'Forum Bobotoh',
      research_date: '2026-12-07',
      persibFacts: mockPersibFacts,
    }),
  });
  assert.equal(unv.status, 201);
  assert.equal(unv.json.item.status, 'unverified');
  const defaultList = await req('/api/content-bank', { cookie: yCookie });
  assert.ok(!defaultList.json.items.some(i => i.id === unv.json.item.id), 'Ide unverified harus disembunyikan dari daftar default');
  const unvList = await req('/api/content-bank?status=unverified', { cookie: yCookie });
  assert.ok(unvList.json.items.some(i => i.id === unv.json.item.id));

  // 7) Ide valid terverifikasi + anti-duplikat (409) + reject wajib alasan (400)
  const goodIdea = await req('/api/content-bank', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'yt-askhila',
      title: 'Persib Naik ke Peringkat 5 BRI Super League Usai Menang 3-1',
      hook: 'PERSIB TEMBUS 5 BESAR',
      angle: 'Bedah kemenangan tandang Persib 3-1 yang membawa Maung Bandung mengoleksi 22 poin di peringkat 5 klasemen.',
      source_name: 'I.League BRI Super League + ANTARA News',
      source_url: 'https://www.ileague.id/table/index/BRI_SUPER_LEAGUE_2026-27',
      research_date: '2026-12-07',
      data_date: '2026-12-07',
      persibFacts: mockPersibFacts,
    }),
  });
  assert.equal(goodIdea.status, 201);
  assert.equal(goodIdea.json.item.status, 'idea');
  assert.equal(goodIdea.json.item.confidence, 'tinggi');
  assert.equal(goodIdea.json.item.fact_status, 'verified');

  // Duplikat judul/tema mirip -> ditolak 409 dengan duplicate_of
  const dupIdea = await req('/api/content-bank', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'yt-askhila',
      title: 'Persib Naik Peringkat 5 BRI Super League Setelah Menang 3-1',
      hook: 'PERSIB 5 BESAR',
      angle: 'Bedah kemenangan tandang Persib 3-1 yang membawa Maung Bandung mengoleksi 22 poin di peringkat 5.',
      source_name: 'ANTARA News',
      research_date: '2026-12-07',
      persibFacts: mockPersibFacts,
    }),
  });
  assert.equal(dupIdea.status, 409);
  assert.ok(dupIdea.json.duplicate_of);

  // Reject tanpa alasan -> 400; dengan alasan -> 200
  assert.equal((await req('/api/content-bank/' + weakSrc.json.item.id + '/reject', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: '' }),
  })).status, 400);
  const rejOk = await req('/api/content-bank/' + weakSrc.json.item.id + '/reject', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'sumber tidak spesifik' }),
  });
  assert.equal(rejOk.status, 200);
  assert.equal(rejOk.json.item.status, 'rejected');
  assert.equal(rejOk.json.item.reject_reason, 'sumber tidak spesifik');
});

test('18. Enforce FB Approval (Teddai 403, Vigay 403, Jkowi OK), Unapprove, Vigay YT Self-Approve & Default Privacy Public', async () => {
  const yCookie = (await loginAs('yogi', 'yogi-pass')).cookie;
  const jCookie = (await loginAs('jkowi', 'jkowi-pass')).cookie;
  const vCookie = (await loginAs('vigay', 'vigay-pass')).cookie;

  // Buat akun teddai dengan can_approve=true & allow_self_approve=true (persis kondisi live 4X sebelum patch!)
  await req('/api/agents', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'teddai',
      display_name: 'Teddai',
      role: 'analyst',
      password: 'teddai-pass',
      can_approve: true,
      allow_self_approve: true,
    }),
  });
  const tCookie = (await loginAs('teddai', 'teddai-pass')).cookie;

  // Teddai bukan poster -> tidak boleh membuat job posting (403)
  assert.equal((await req('/api/queue', {
    method: 'POST', cookie: tCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4', target: 'fb-moodbyte', title: 'Teddai Post Attempt' }),
  })).status, 403);

  // Jkowi buat job Facebook pending_approval (tanpa privacyStatus -> harus default 'public', bukan 'unlisted')
  const fbJob = await req('/api/queue', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'fb-moodbyte',
      title: 'The Right Door FB Enforcement Test',
      initial_status: 'pending_approval',
    }),
  });
  assert.equal(fbJob.status, 201);
  assert.equal(fbJob.json.job.privacyStatus, 'public');
  const fbId = fbJob.json.job.id;

  // Teddai & Vigay WAJIB DITOLAK 403 saat mencoba approve job Facebook (walau Teddai punya can_approve=true!)
  const tApp = await req('/api/jobs/' + fbId + '/approve', { method: 'POST', cookie: tCookie });
  assert.equal(tApp.status, 403);
  assert.ok(/yogi atau jkowi/i.test(tApp.json.error));

  const vApp = await req('/api/jobs/' + fbId + '/approve', { method: 'POST', cookie: vCookie });
  assert.equal(vApp.status, 403);

  // Jkowi boleh approve job Facebook sendiri setelah QC lolos -> 200 queued
  const jApp = await req('/api/jobs/' + fbId + '/approve', { method: 'POST', cookie: jCookie });
  assert.equal(jApp.status, 200);
  assert.equal(jApp.json.job.status, 'queued');
  assert.equal(jApp.json.job.approved_by, 'jkowi');

  // Unapprove: Teddai & Vigay ditolak 403; Jkowi/Yogi berhasil mengembalikan queued -> pending_approval
  assert.equal((await req('/api/jobs/' + fbId + '/unapprove', { method: 'POST', cookie: tCookie })).status, 403);
  assert.equal((await req('/api/jobs/' + fbId + '/unapprove', { method: 'POST', cookie: vCookie })).status, 403);
  const unapp = await req('/api/jobs/' + fbId + '/unapprove', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: 'Perlu cek ulang caption' }),
  });
  assert.equal(unapp.status, 200);
  assert.equal(unapp.json.job.status, 'pending_approval');
  assert.equal(unapp.json.job.unapproved_by, 'jkowi');
  assert.ok(unapp.json.job.unapproved_at);
  assert.ok(unapp.json.job.unapproved_at_wib.endsWith('+07:00'));
  await req('/api/jobs/' + fbId, { method: 'DELETE', cookie: yCookie });

  // Alur YouTube tidak rusak: Vigay tetap boleh self-approve job YouTube buatannya sendiri + default privacy 'public'
  const ytJob = await req('/api/queue', {
    method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'yt-askhila',
      title: 'Vigay YT Askhila Self-Approve Test',
      thumbnail: 'videos/moodbyte-platformer/askhila-cover.jpg',
      initial_status: 'pending_approval',
    }),
  });
  assert.equal(ytJob.status, 201);
  assert.equal(ytJob.json.job.privacyStatus, 'public', 'Default privacy YT tidak boleh unlisted');
  const vYtApp = await req('/api/jobs/' + ytJob.json.job.id + '/approve', { method: 'POST', cookie: vCookie });
  assert.equal(vYtApp.status, 200);
  assert.equal(vYtApp.json.job.approved_by, 'vigay');
  await req('/api/jobs/' + ytJob.json.job.id, { method: 'DELETE', cookie: yCookie });
});

test('19. WIB Timestamps (+07:00), Google Drive Backup Fallback, & Token Health Monitor (7-Day YT Warning)', async () => {
  const { executeJob } = require('./lib/worker');
  const { updateDestination } = require('./lib/store');
  const yCookie = (await loginAs('yogi', 'yogi-pass')).cookie;

  // 1) Item E: scheduled_at UTC 12:10 -> scheduled_at_wib WAJIB 19:10:00+07:00 di job, /api/queue, & /api/calendar
  const wibJob = await req('/api/queue', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'yt-moodbyte',
      title: 'WIB Offset Verification Job',
      scheduled_at: '2026-12-07T12:10:00.000Z',
      initial_status: 'draft',
    }),
  });
  assert.equal(wibJob.status, 201);
  assert.equal(wibJob.json.job.scheduled_at, '2026-12-07T12:10:00.000Z');
  assert.equal(wibJob.json.job.scheduled_at_wib, '2026-12-07T19:10:00+07:00');

  const qRes = await req('/api/queue', { cookie: yCookie });
  const qItem = qRes.json.jobs.find(j => j.id === wibJob.json.job.id);
  assert.equal(qItem.scheduled_at_wib, '2026-12-07T19:10:00+07:00');

  const calRes = await req('/api/calendar?month=2026-12', { cookie: yCookie });
  const calItem = calRes.json.jobs.find(j => j.id === wibJob.json.job.id);
  assert.equal(calItem.scheduled_at_wib, '2026-12-07T19:10:00+07:00');
  await req('/api/jobs/' + wibJob.json.job.id, { method: 'DELETE', cookie: yCookie });

  // 2) Item D: Google Drive Fallback saat file tidak ada di NAS
  const mockDrive = require('http').createServer((dreq, dres) => {
    if (dreq.url.includes('/files/1DriveMockFileId123456789?alt=media') && dreq.headers.authorization === 'Bearer mock-drive-token') {
      dres.writeHead(200, { 'Content-Type': 'video/mp4' });
      return dres.end(Buffer.from('MOCK_DRIVE_MP4_BYTES_1234567890'));
    }
    dres.writeHead(404);
    dres.end('not found');
  });
  await new Promise(resolve => mockDrive.listen(0, '127.0.0.1', resolve));
  const drivePort = mockDrive.address().port;
  const manifestPath = path.join(TMP, 'videos-manifest.md');
  fs.writeFileSync(manifestPath, '| Video Path | Drive File ID |\n|---|---|\n| videos/missing-nas/backup-clip.mp4 | 1DriveMockFileId123456789 |\n');

  const prevMan = CFG.DRIVE_MANIFEST_PATH;
  const prevTok = CFG.DRIVE_ACCESS_TOKEN;
  const prevApi = CFG.DRIVE_API_BASE;
  CFG.DRIVE_MANIFEST_PATH = manifestPath;
  CFG.DRIVE_ACCESS_TOKEN = 'mock-drive-token';
  CFG.DRIVE_API_BASE = 'http://127.0.0.1:' + drivePort;

  try {
    const drvJob = addJob({
      file: 'videos/missing-nas/backup-clip.mp4',
      target: 'yt-moodbyte',
      title: 'Drive Fallback Test Clip',
      dry_run: true,
    }, 'yogi', 'queued');
    const done = await executeJob(drvJob);
    assert.equal(done.status, 'dry_run_ok');
    assert.equal(done.file_source, 'drive');
    assert.equal(done.result.file_source, 'drive');
    assert.equal(done.result.drive_file_id, '1DriveMockFileId123456789');
    await req('/api/jobs/' + drvJob.id, { method: 'DELETE', cookie: yCookie });
  } finally {
    CFG.DRIVE_MANIFEST_PATH = prevMan;
    CFG.DRIVE_ACCESS_TOKEN = prevTok;
    CFG.DRIVE_API_BASE = prevApi;
    mockDrive.close();
  }

  // 3) Item F: Monitor Kesehatan Token -> peringatan 2 hari sebelum expired 7 hari YT Testing Mode
  const sixDaysAgo = new Date(Date.now() - 6 * 86400000).toISOString();
  updateDestination('yt-moodbyte', { token_updated_at: sixDaysAgo });
  const thRes = await req('/api/settings/token-health', { cookie: yCookie });
  assert.equal(thRes.status, 200);
  const ym = thRes.json.items.find(i => i.id === 'yt-moodbyte');
  assert.equal(ym.status, 'warning', 'Token YT berumur 6 hari (sisa 1 hari) harus memicu warning');
  assert.ok(thRes.json.alert_count >= 1);
  assert.ok(thRes.json.drive_fallback && typeof thRes.json.drive_fallback.ready === 'boolean');
});

test('20. Blogger Teknopedia Integration (API v3, Article Jobs, Mon/Wed/Fri 09:53 WIB, Approval/QC, Verification & Token Health)', async () => {
  const http = require('http');
  const { executeJob } = require('./lib/worker');
  const { updateDestination } = require('./lib/store');
  const { clearBloggerAccess } = require('./lib/blogger');

  const yCookie = (await loginAs('yogi', 'yogi-pass')).cookie;
  const jCookie = (await loginAs('jkowi', 'jkowi-pass')).cookie;
  const vCookie = (await loginAs('vigay', 'vigay-pass')).cookie;
  const tCookie = (await loginAs('teddai', 'teddai-pass')).cookie;

  // 1) Destinasi blogger-teknopedia terdaftar & slot Senin/Rabu/Jumat 09:53 WIB
  const destsRes = await req('/api/destinations', { cookie: yCookie });
  assert.equal(destsRes.status, 200);
  const bDest = destsRes.json.destinations.find(d => d.id === 'blogger-teknopedia');
  assert.ok(bDest, 'Destinasi blogger-teknopedia wajib ada');
  assert.equal(bDest.platform, 'blogger');
  assert.equal(bDest.content_type, 'article');
  assert.equal(bDest.privacy_default, 'n/a');
  assert.deepEqual(bDest.slots_wib, ['09:53']);
  assert.deepEqual(bDest.schedule_days_wib, [1, 3, 5]);

  const slotsRes = await req('/api/schedule/next-slots?target=blogger-teknopedia&count=6', { cookie: yCookie });
  assert.equal(slotsRes.status, 200);
  assert.equal(slotsRes.json.slots.length, 6);
  for (const s of slotsRes.json.slots) {
    assert.equal(s.wib_time, '09:53');
    const dow = new Date(s.wib_date + 'T00:00:00Z').getUTCDay();
    assert.ok([1, 3, 5].includes(dow), 'Slot Blogger harus Senin(1)/Rabu(3)/Jumat(5), dapat dow=' + dow + ' (' + s.wib_date + ')');
  }

  // 2) Validasi ketat tipe job: artikel tanpa content ditolak, video ke Blogger ditolak, campur target ditolak
  assert.equal((await req('/api/queue', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'blogger-teknopedia', title: 'Tanpa Konten' }),
  })).status, 400, 'Artikel tanpa content harus ditolak 400');

  assert.equal((await req('/api/queue', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'blogger-teknopedia', file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4', title: 'Video ke Blogger' }),
  })).status, 400, 'Job video ke blogger-teknopedia harus ditolak 400');

  assert.equal((await req('/api/queue', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targets: ['blogger-teknopedia', 'yt-moodbyte'],
      title: 'Campur Target',
      content: '<p>Tes</p>',
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
    }),
  })).status, 400, 'Campur target Blogger + Video harus ditolak 400');

  assert.equal((await req('/api/queue', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'yt-moodbyte', title: 'Video Tanpa File' }),
  })).status, 400, 'Job video tanpa file harus ditolak 400');

  // 3) Konversi Markdown -> HTML via endpoint + pembuatan job artikel WAJIB masuk pending_approval (walau minta queued!)
  const mdConv = await req('/api/blogger/md-to-html', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ markdown: '# Apa Itu AI Agent\n\nIni **penjelasan** praktis:\n- Poin 1\n- Poin 2' }),
  });
  assert.equal(mdConv.status, 200);
  assert.ok(mdConv.json.html.includes('<h1>Apa Itu AI Agent</h1>'));
  assert.ok(mdConv.json.html.includes('<strong>penjelasan</strong>'));
  assert.ok(mdConv.json.html.includes('<ul>'));

  const artCreate = await req('/api/queue', {
    method: 'POST', cookie: jCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'blogger-teknopedia',
      title: 'Apa Itu AI Agent — Panduan Pemula',
      markdown: '## Pengantar\n\nArtikel **AI Agent** untuk pemula.',
      labels: ['AI', 'Tutorial'],
      scheduled_at: '2026-12-09T02:53:00.000Z',
      initial_status: 'queued', // HARUS dipaksa jadi pending_approval!
    }),
  });
  assert.equal(artCreate.status, 201);
  const artJob = artCreate.json.job;
  assert.equal(artJob.job_type, 'article');
  assert.equal(artJob.status, 'pending_approval', 'Job Blogger tidak boleh langsung queued tanpa approval');
  assert.equal(artJob.scheduled_at_wib, '2026-12-09T09:53:00+07:00');
  assert.deepEqual(artJob.labels, ['AI', 'Tutorial']);
  assert.ok(artJob.content.includes('<h2>Pengantar</h2>'));
  assert.equal(artJob.file || null, null, 'Job artikel tidak boleh membawa field file');

  // 4) Approval Blogger: Teddai 403, Vigay 403; Teddai BOLEH beri catatan QC via request-revision; Jkowi/Yogi BOLEH approve
  assert.equal((await req('/api/jobs/' + artJob.id + '/approve', { method: 'POST', cookie: tCookie })).status, 403);
  assert.equal((await req('/api/jobs/' + artJob.id + '/approve', { method: 'POST', cookie: vCookie })).status, 403);

  const qcRev = await req('/api/jobs/' + artJob.id + '/request-revision', {
    method: 'POST', cookie: tCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: 'QC Teddai: tambahkan contoh kasus praktis' }),
  });
  assert.equal(qcRev.status, 200, 'Teddai harus boleh memberi catatan QC / revisi artikel Blogger');
  assert.equal(qcRev.json.job.status, 'draft');
  assert.match(qcRev.json.job.review_note, /QC Teddai/);

  // Ajukan ulang ke pending_approval lalu approve oleh Jkowi
  const resub = await req('/api/jobs/' + artJob.id + '/submit-review', { method: 'POST', cookie: jCookie });
  assert.equal(resub.status, 200);
  assert.equal(resub.json.job.status, 'pending_approval');

  const jApp = await req('/api/jobs/' + artJob.id + '/approve', { method: 'POST', cookie: jCookie });
  assert.equal(jApp.status, 200);
  assert.equal(jApp.json.job.status, 'queued');
  assert.equal(jApp.json.job.approved_by, 'jkowi');

  // Unapprove Blogger: Teddai & Vigay ditolak 403, Yogi OK
  assert.equal((await req('/api/jobs/' + artJob.id + '/unapprove', { method: 'POST', cookie: tCookie })).status, 403);
  assert.equal((await req('/api/jobs/' + artJob.id + '/unapprove', { method: 'POST', cookie: vCookie })).status, 403);
  assert.equal((await req('/api/jobs/' + artJob.id + '/unapprove', { method: 'POST', cookie: yCookie })).status, 200);

  // 5) Mock Blogger API v3 + Mock OAuth + Mock public URL verification
  const mockLog = [];
  let publicUrlStatus = 200;
  let mockPort = 0;
  const mockServer = http.createServer((mreq, mres) => {
    const chunks = [];
    mreq.on('data', c => chunks.push(c));
    mreq.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      mockLog.push({ method: mreq.method, url: mreq.url, body: bodyStr });
      if (mreq.url === '/oauth/token' && mreq.method === 'POST') {
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        if (bodyStr.includes('grant_type=authorization_code')) {
          return mres.end(JSON.stringify({ access_token: 'mock-blogger-acc-1', refresh_token: 'mock-blogger-ref-1710', expires_in: 3600 }));
        }
        return mres.end(JSON.stringify({ access_token: 'mock-blogger-acc-2', expires_in: 3600 }));
      }
      if (mreq.url === '/blogger/v3/users/self/blogs' && mreq.method === 'GET') {
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({
          items: [
            { id: '111000999', name: 'Blog Lain', url: 'https://other.blogspot.com/' },
            { id: '8877665544332211', name: 'Teknopedia', url: 'https://www.diteknopedia.my.id/', posts: { totalItems: 22 } },
          ],
        }));
      }
      if (mreq.url.startsWith('/blogger/v3/blogs/8877665544332211/posts?isDraft=') && mreq.method === 'POST') {
        const isDraftQ = mreq.url.includes('isDraft=true');
        const payload = JSON.parse(bodyStr || '{}');
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({
          id: isDraftQ ? 'post-draft-1' : 'post-live-1',
          status: isDraftQ ? 'DRAFT' : 'LIVE',
          title: payload.title,
          url: 'http://127.0.0.1:' + mockPort + '/public-post/' + (isDraftQ ? 'draft' : 'live'),
          published: payload.published || new Date().toISOString(),
        }));
      }
      if (mreq.url.startsWith('/blogger/v3/blogs/8877665544332211/posts/post-draft-1/publish?publishDate=') && mreq.method === 'POST') {
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({
          id: 'post-draft-1',
          status: 'SCHEDULED',
          url: 'http://127.0.0.1:' + mockPort + '/public-post/scheduled',
        }));
      }
      if (/^\/blogger\/v3\/blogs\/8877665544332211\/posts\/post-(draft|live)-1$/.test(mreq.url) && mreq.method === 'GET') {
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({ id: mreq.url.split('/').pop(), status: 'LIVE' }));
      }
      if (mreq.url.startsWith('/public-post/')) {
        mres.writeHead(publicUrlStatus, { 'Content-Type': 'text/html' });
        return mres.end(publicUrlStatus === 200 ? '<html><body>OK</body></html>' : 'Not Found');
      }
      mres.writeHead(404, { 'Content-Type': 'application/json' });
      mres.end(JSON.stringify({ error: 'unexpected mock path ' + mreq.url }));
    });
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  mockPort = mockServer.address().port;

  const prevApiBase = CFG.BLOGGER_API_BASE;
  const prevTokUrl = CFG.BLOGGER_TOKEN_URL;
  const prevCid = CFG.YT_CLIENT_ID;
  const prevCsec = CFG.YT_CLIENT_SECRET;
  const prevYtTok = CFG.YT_MOODBYTE_REFRESH_TOKEN;
  CFG.BLOGGER_API_BASE = 'http://127.0.0.1:' + mockPort + '/blogger/v3';
  CFG.BLOGGER_TOKEN_URL = 'http://127.0.0.1:' + mockPort + '/oauth/token';
  CFG.YT_CLIENT_ID = 'shared-kontenhub-cid';
  CFG.YT_CLIENT_SECRET = 'shared-kontenhub-csec';
  clearBloggerAccess();

  try {
    // OAuth URL generation
    const authUrlRes = await req('/api/blogger/auth-url?channel=blogger-teknopedia', { cookie: yCookie });
    assert.equal(authUrlRes.status, 200);
    assert.ok(authUrlRes.json.url.includes('https://accounts.google.com/o/oauth2/v2/auth'));
    assert.ok(authUrlRes.json.url.includes(encodeURIComponent('https://www.googleapis.com/auth/blogger')));

    // OAuth exchange + auto blog discovery (matching diteknopedia.my.id -> 8877665544332211)
    const exRes = await req('/api/blogger/auth-code', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'blogger-teknopedia', code: 'fake-google-auth-code' }),
    });
    assert.equal(exRes.status, 200);
    assert.equal(exRes.json.ok, true);
    assert.equal(exRes.json.blog_id, '8877665544332211');
    assert.equal(CFG.BLOGGER_REFRESH_TOKEN, 'mock-blogger-ref-1710');
    assert.equal(CFG.BLOGGER_BLOG_ID, '8877665544332211');
    // Token YouTube lama TIDAK boleh tersentuh!
    assert.equal(CFG.YT_MOODBYTE_REFRESH_TOKEN, prevYtTok);

    // /health menunjukkan status blogger_teknopedia & blogger_blog_id
    const healthRes = await req('/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.blogger_teknopedia, 'ada');
    assert.equal(healthRes.json.blogger_blog_id, 'ada');

    // Dry-run artikel -> dry_run_ok tanpa memanggil posts.insert
    const dryJob = addJob({
      job_type: 'article',
      target: 'blogger-teknopedia',
      title: 'Dry Run Artikel',
      content: '<p>Tes dry run</p>',
      dry_run: true,
    }, 'yogi', 'queued');
    const dryDone = await executeJob(dryJob);
    assert.equal(dryDone.status, 'dry_run_ok');
    assert.equal(mockLog.some(l => l.url.includes('/posts?')), false);
    await req('/api/jobs/' + dryJob.id, { method: 'DELETE', cookie: yCookie });

    // Publish LIVE sukses + verifikasi URL HTTP 200 -> status 'posted'
    publicUrlStatus = 200;
    const liveJob = addJob({
      job_type: 'article',
      target: 'blogger-teknopedia',
      title: 'Artikel Live Terverifikasi',
      content: '<p>Isi artikel lengkap</p>',
      labels: ['AI'],
    }, 'yogi', 'queued');
    const liveDone = await executeJob(liveJob);
    assert.equal(liveDone.status, 'posted');
    assert.equal(liveDone.result.post_id, 'post-live-1');
    assert.equal(liveDone.verification.ok, true);
    assert.equal(liveDone.verification.checks.url_http_200, true);
    await req('/api/jobs/' + liveJob.id, { method: 'DELETE', cookie: yCookie });

    // Publish LIVE tapi cek URL publik gagal (HTTP 404) -> WAJIB 'posted_unverified' (JANGAN klaim sukses!)
    publicUrlStatus = 404;
    const unvJob = addJob({
      job_type: 'article',
      target: 'blogger-teknopedia',
      title: 'Artikel URL 404',
      content: '<p>Isi artikel</p>',
    }, 'yogi', 'queued');
    const unvDone = await executeJob(unvJob);
    assert.equal(unvDone.status, 'posted_unverified', 'Gagal verifikasi HTTP 200 wajib berstatus posted_unverified');
    assert.equal(unvDone.verification.ok, false);
    assert.equal(unvDone.verification.checks.url_http_200, false);
    await req('/api/jobs/' + unvJob.id, { method: 'DELETE', cookie: yCookie });

    // Mode Draft (is_draft: true) -> posts.insert?isDraft=true + verifikasi via posts.get
    const draftJob = addJob({
      job_type: 'article',
      target: 'blogger-teknopedia',
      title: 'Artikel Draf Blogger',
      content: '<p>Draf dulu</p>',
      is_draft: true,
    }, 'yogi', 'queued');
    const draftDone = await executeJob(draftJob);
    assert.equal(draftDone.status, 'posted');
    assert.equal(draftDone.result.is_draft, true);
    assert.equal(draftDone.verification.ok, true);
    await req('/api/jobs/' + draftJob.id, { method: 'DELETE', cookie: yCookie });

    // Mode Schedule masa depan -> posts.insert?isDraft=true lalu posts.publish?publishDate=...
    const futureIso = new Date(Date.now() + 2 * 86400000).toISOString();
    const schedJob = addJob({
      job_type: 'article',
      target: 'blogger-teknopedia',
      title: 'Artikel Terjadwal Blogger',
      content: '<p>Jadwal otomatis</p>',
      scheduled_at: futureIso,
    }, 'yogi', 'queued');
    const schedDone = await executeJob(schedJob);
    assert.equal(schedDone.status, 'posted');
    assert.equal(schedDone.result.scheduled_on_blogger, true);
    assert.ok(mockLog.some(l => l.url.includes('/posts/post-draft-1/publish?publishDate=')), 'Schedule masa depan harus memanggil posts.publish?publishDate=');
    await req('/api/jobs/' + schedJob.id, { method: 'DELETE', cookie: yCookie });

    // 6) Monitor Kesehatan Token menampilkan blogger-teknopedia + peringatan 7 hari Testing Mode
    const sixDaysAgo = new Date(Date.now() - 6 * 86400000).toISOString();
    updateDestination('blogger-teknopedia', { token_updated_at: sixDaysAgo });
    const thRes = await req('/api/settings/token-health', { cookie: yCookie });
    assert.equal(thRes.status, 200);
    const bItem = thRes.json.items.find(i => i.id === 'blogger-teknopedia');
    assert.ok(bItem, 'Token health wajib memuat blogger-teknopedia');
    assert.equal(bItem.platform, 'blogger');
    assert.equal(bItem.status, 'warning', 'Token Blogger umur 6 hari harus memicu warning Testing Mode 7 hari');
    assert.equal(bItem.blog_id, '8877665544332211');
  } finally {
    CFG.BLOGGER_API_BASE = prevApiBase;
    CFG.BLOGGER_TOKEN_URL = prevTokUrl;
    CFG.YT_CLIENT_ID = prevCid;
    CFG.YT_CLIENT_SECRET = prevCsec;
    clearBloggerAccess();
    mockServer.close();
    await req('/api/jobs/' + artJob.id, { method: 'DELETE', cookie: yCookie });
  }
});

test('21. 4X Performance Optimizations (Gzip, Static RAM Cache + 304, NAS Dir Cache, Queue Content Trim, Auto-Archive & Log Rotation)', async () => {
  const http = require('http');
  const zlib = require('zlib');
  const { listJobs, getStoreCacheStats, clearStoreCache, aiLog, aiUsageStats } = require('./lib/store');
  const { AI_LOG_FILE, LOGS_DIR } = require('./lib/config');

  const yCookie = (await loginAs('yogi', 'yogi-pass')).cookie;
  const vCookie = (await loginAs('vigay', 'vigay-pass')).cookie;

  // Helper HTTP mentah agar bisa mengecek header Content-Encoding: gzip & panjang byte terkompresi langsung
  function rawGet(urlPath, headers) {
    return new Promise((resolve, reject) => {
      const u = new URL(baseUrl + urlPath);
      const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers: headers || {} }, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
      });
      r.on('error', reject);
      r.end();
    });
  }

  // 1) Static asset pre-compressed gzip + immutable + ETag 304
  const appGz = await rawGet('/app.js?v=perfcheck', { 'Accept-Encoding': 'gzip' });
  assert.equal(appGz.status, 200);
  assert.equal(appGz.headers['content-encoding'], 'gzip');
  assert.match(appGz.headers['cache-control'] || '', /immutable/);
  assert.ok(appGz.headers.etag, 'ETag wajib ada pada aset statis');
  const rawAppLen = fs.statSync(path.join(__dirname, 'public', 'app.js')).size;
  assert.ok(appGz.buf.length < rawAppLen * 0.45, 'app.js gzip harus jauh lebih kecil dari raw (' + appGz.buf.length + ' vs ' + rawAppLen + ')');
  assert.equal(zlib.gunzipSync(appGz.buf).length, rawAppLen);

  const notMod = await rawGet('/app.js?v=perfcheck', { 'Accept-Encoding': 'gzip', 'If-None-Match': appGz.headers.etag });
  assert.equal(notMod.status, 304);

  // JSON > 1KB juga dikompresi gzip otomatis
  const destGz = await rawGet('/api/destinations', { 'Accept-Encoding': 'gzip', Cookie: yCookie });
  assert.equal(destGz.status, 200);
  assert.equal(destGz.headers['content-encoding'], 'gzip');
  const parsedDest = JSON.parse(zlib.gunzipSync(destGz.buf).toString('utf8'));
  assert.ok(Array.isArray(parsedDest.destinations) && parsedDest.destinations.length >= 4);

  // 2) NAS Read-Through Dir Cache + clone safety + write invalidation
  clearStoreCache();
  const s0 = getStoreCacheStats();
  const jobsA = listJobs();
  const s1 = getStoreCacheStats();
  assert.equal(s1.dir_misses, s0.dir_misses + 1);
  const jobsB = listJobs();
  const s2 = getStoreCacheStats();
  assert.equal(s2.dir_hits, s1.dir_hits + 1, 'Pemanggilan listJobs kedua wajib hit RAM cache');

  // 3) Queue list strips bulky article HTML content; GET /api/jobs/:id & ?include_content=1 return full HTML
  const bigHtml = '<p>' + 'Artikel panjang untuk uji trim payload antrean. '.repeat(120) + '</p>';
  const bigArt = await req('/api/queue', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'blogger-teknopedia',
      title: 'Uji Trim Payload Artikel',
      content: bigHtml,
      initial_status: 'draft',
    }),
  });
  assert.equal(bigArt.status, 201);
  const bigId = bigArt.json.job.id;

  const qList = await req('/api/queue', { cookie: yCookie });
  const listRow = qList.json.jobs.find(j => j.id === bigId);
  assert.ok(listRow);
  assert.equal(listRow.content, undefined, 'GET /api/queue tidak boleh mengirim HTML artikel penuh secara default');
  assert.equal(listRow.has_content, true);
  assert.ok(listRow.content_bytes > 4000);
  assert.ok(listRow.content_preview && listRow.content_preview.length > 20);

  const fullDetail = await req('/api/jobs/' + bigId, { cookie: yCookie });
  assert.equal(fullDetail.status, 200);
  assert.equal(fullDetail.json.job.content, bigHtml, 'GET /api/jobs/:id wajib mengembalikan HTML artikel lengkap');

  const qFull = await req('/api/queue?include_content=1', { cookie: yCookie });
  const fullRow = qFull.json.jobs.find(j => j.id === bigId);
  assert.equal(fullRow.content, bigHtml);
  await req('/api/jobs/' + bigId, { method: 'DELETE', cookie: yCookie });

  // 4) Auto-Archive old posted jobs (> 45 hari) tanpa menyentuh job baru/queued
  const oldPosted = addJob({
    file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
    target: 'yt-moodbyte',
    title: 'Old Posted Job For Archive',
  }, 'yogi', 'queued');
  oldPosted.status = 'posted';
  oldPosted.posted_at = new Date(Date.now() - 60 * 86400000).toISOString();
  saveJob(oldPosted);

  const recentPosted = addJob({
    file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
    target: 'yt-moodbyte',
    title: 'Recent Posted Job Keep Active',
  }, 'yogi', 'queued');
  recentPosted.status = 'posted';
  recentPosted.posted_at = new Date(Date.now() - 2 * 86400000).toISOString();
  saveJob(recentPosted);

  // Non-owner dilarang arsipkan manual
  assert.equal((await req('/api/queue/archive', {
    method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ days: 45 }),
  })).status, 403);

  const archRes = await req('/api/queue/archive', {
    method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ days: 45 }),
  });
  assert.equal(archRes.status, 200);
  assert.ok(archRes.json.archived_count >= 1);
  assert.ok(archRes.json.archived.some(x => x.id === oldPosted.id));

  const qAfterArch = await req('/api/queue', { cookie: yCookie });
  assert.equal(qAfterArch.json.jobs.some(j => j.id === oldPosted.id), false, 'Job posted >45 hari harus pindah dari antrean aktif');
  assert.equal(qAfterArch.json.jobs.some(j => j.id === recentPosted.id), true, 'Job posted 2 hari lalu harus tetap di antrean aktif');

  const qWithArch = await req('/api/queue?include_archived=1', { cookie: yCookie });
  const archFound = qWithArch.json.jobs.find(j => j.id === oldPosted.id);
  assert.ok(archFound && archFound.archived === true);
  await req('/api/jobs/' + recentPosted.id, { method: 'DELETE', cookie: yCookie });

  // 5) Log Rotation + AI Usage RAM Cache
  const prevMaxLog = CFG.MAX_LOG_BYTES;
  CFG.MAX_LOG_BYTES = '4096';
  try {
    for (let i = 0; i < 60; i++) {
      aiLog({ at: new Date().toISOString(), agent: 'jkowi', status: 'ok', detail: 'padding-log-entry-'.repeat(4) + i });
    }
    const archDir = path.join(LOGS_DIR, 'archive');
    assert.ok(fs.existsSync(archDir) && fs.readdirSync(archDir).some(f => f.startsWith('ai-')), 'Log AI wajib ter-rotasi ke logs/archive/');
    assert.ok(fs.statSync(AI_LOG_FILE).size < 6000, 'File ai-usage.jsonl aktif harus menyusut setelah rotasi');
    const stBefore = getStoreCacheStats();
    aiUsageStats();
    aiUsageStats();
    const stAfter = getStoreCacheStats();
    assert.ok(stAfter.ai_usage_hits > stBefore.ai_usage_hits, 'aiUsageStats wajib memakai RAM cache');
  } finally {
    CFG.MAX_LOG_BYTES = prevMaxLog;
  }

  // 6) Diagnostics endpoint /api/settings/perf (owner/full_access only)
  assert.equal((await req('/api/settings/perf', { cookie: vCookie })).status, 403);
  const perfRes = await req('/api/settings/perf', { cookie: yCookie });
  assert.equal(perfRes.status, 200);
  assert.equal(perfRes.json.gzip_enabled, true);
  assert.ok(perfRes.json.memory_mb && perfRes.json.memory_mb.rss > 0);
  assert.ok(perfRes.json.cache && perfRes.json.cache.dir_hits >= 1);
});

test('22. YouTube Outlier Research (Suggest 0 Quota, API v3 Filter Duration/Date/Popularity/MaxSubs, Cache 0u, Save Bank, Task & AI Adapt)', async () => {
  const http = require('http');
  const { clearYtOutlierCache, parseIsoDurationSec, formatDurationLabel } = require('./lib/yt-outlier');

  assert.equal(parseIsoDurationSec('PT1H2M30S'), 3750);
  assert.equal(parseIsoDurationSec('PT21M5S'), 1265);
  assert.equal(parseIsoDurationSec('PT2M55S'), 175);
  assert.equal(formatDurationLabel(1265), '21:05');
  assert.equal(formatDurationLabel(3750), '1:02:30');

  const yCookie = (await loginAs('yogi', 'yogi-pass')).cookie;
  const searchCalls = [];

  const mockYt = http.createServer((mreq, mres) => {
    const u = new URL(mreq.url, 'http://127.0.0.1');
    if (u.pathname === '/suggest') {
      const q = u.searchParams.get('q') || '';
      mres.writeHead(200, { 'Content-Type': 'application/json' });
      return mres.end(JSON.stringify([q, [q + ' koplo', q + ' hits 2026', q + ' terbaru']]));
    }
    if (u.pathname === '/yt/v3/search') {
      searchCalls.push(Object.fromEntries(u.searchParams.entries()));
      const dur = u.searchParams.get('videoDuration') || 'any';
      mres.writeHead(200, { 'Content-Type': 'application/json' });
      if (dur === 'short') {
        return mres.end(JSON.stringify({
          items: [
            { id: { videoId: 'vid-short-ok' } },
            { id: { videoId: 'vid-short-too-long' } },
          ],
        }));
      }
      return mres.end(JSON.stringify({
        items: [
          { id: { videoId: 'vid-breakout-1' } },
          { id: { videoId: 'vid-breakout-2' } },
          { id: { videoId: 'vid-big-ch' } },
          { id: { videoId: 'vid-too-short-for-long' } },
        ],
      }));
    }
    if (u.pathname === '/yt/v3/videos') {
      const ids = (u.searchParams.get('id') || '').split(',');
      const catalog = {
        'vid-breakout-1': {
          id: 'vid-breakout-1',
          snippet: { title: 'Tutorial AI Agent Lengkap Pemula 2026', channelId: 'ch-small-1', channelTitle: 'Belajar AI Kecil', publishedAt: new Date(Date.now() - 5 * 86400000).toISOString(), thumbnails: { medium: { url: 'https://i.ytimg.com/vi/vid-breakout-1/mqdefault.jpg' } } },
          statistics: { viewCount: '120000', likeCount: '4500', commentCount: '210' },
          contentDetails: { duration: 'PT25M10S' },
        },
        'vid-breakout-2': {
          id: 'vid-breakout-2',
          snippet: { title: 'Cara Otomasi Konten Tanpa Coding', channelId: 'ch-small-2', channelTitle: 'Kreator Baru', publishedAt: new Date(Date.now() - 10 * 86400000).toISOString(), thumbnails: { medium: { url: 'https://i.ytimg.com/vi/vid-breakout-2/mqdefault.jpg' } } },
          statistics: { viewCount: '85000', likeCount: '3100', commentCount: '95' },
          contentDetails: { duration: 'PT22M00S' },
        },
        'vid-big-ch': {
          id: 'vid-big-ch',
          snippet: { title: 'Video Channel Besar 50K Sub', channelId: 'ch-big', channelTitle: 'Mega Channel', publishedAt: new Date(Date.now() - 3 * 86400000).toISOString() },
          statistics: { viewCount: '900000', likeCount: '20000', commentCount: '500' },
          contentDetails: { duration: 'PT35M00S' },
        },
        'vid-too-short-for-long': {
          id: 'vid-too-short-for-long',
          snippet: { title: 'Video 5 Menit Nyasar', channelId: 'ch-small-1', channelTitle: 'Belajar AI Kecil', publishedAt: new Date(Date.now() - 2 * 86400000).toISOString() },
          statistics: { viewCount: '50000', likeCount: '1000', commentCount: '20' },
          contentDetails: { duration: 'PT5M00S' },
        },
        'vid-short-ok': {
          id: 'vid-short-ok',
          snippet: { title: 'Retro Pixel Motivation 60s', channelId: 'ch-small-1', channelTitle: 'Belajar AI Kecil', publishedAt: new Date(Date.now() - 4 * 86400000).toISOString() },
          statistics: { viewCount: '42000', likeCount: '1800', commentCount: '44' },
          contentDetails: { duration: 'PT58S' },
        },
        'vid-short-too-long': {
          id: 'vid-short-too-long',
          snippet: { title: 'Video 3.5 Menit Lewat Batas Shorts 3m', channelId: 'ch-small-1', channelTitle: 'Belajar AI Kecil', publishedAt: new Date(Date.now() - 4 * 86400000).toISOString() },
          statistics: { viewCount: '99000', likeCount: '2000', commentCount: '50' },
          contentDetails: { duration: 'PT3M30S' },
        },
      };
      mres.writeHead(200, { 'Content-Type': 'application/json' });
      return mres.end(JSON.stringify({ items: ids.map(id => catalog[id]).filter(Boolean) }));
    }
    if (u.pathname === '/yt/v3/channels') {
      mres.writeHead(200, { 'Content-Type': 'application/json' });
      return mres.end(JSON.stringify({
        items: [
          { id: 'ch-small-1', snippet: { title: 'Belajar AI Kecil', customUrl: '@belajaraikecil' }, statistics: { subscriberCount: '1800', hiddenSubscriberCount: false } },
          { id: 'ch-small-2', snippet: { title: 'Kreator Baru', customUrl: '@kreatorbaru' }, statistics: { subscriberCount: '900', hiddenSubscriberCount: false } },
          { id: 'ch-big', snippet: { title: 'Mega Channel', customUrl: '@megachannel' }, statistics: { subscriberCount: '50000', hiddenSubscriberCount: false } },
        ],
      }));
    }
    if (u.pathname === '/omni/v1/chat/completions' && mreq.method === 'POST') {
      mres.writeHead(200, { 'Content-Type': 'application/json' });
      return mres.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify([
              { title: 'Build Your First Free AI Agent in 20 Minutes', hook: 'No Coding Required', angle: 'Step-by-step practical guide adapting the breakout format for beginner tech audiences.' },
              { title: 'Why Small AI Workflows Beat Big Tools', hook: 'Small Beats Big', angle: 'Comparing lightweight self-hosted automations against heavy paid SaaS platforms.' },
              { title: 'Daily AI Routine That Saves 2 Hours', hook: 'Save Two Hours Daily', angle: 'Concrete workflow breakdown inspired by high-retention beginner AI tutorials.' },
            ]),
          },
        }],
      }));
    }
    mres.writeHead(404);
    mres.end('{}');
  });
  await new Promise(resolve => mockYt.listen(0, '127.0.0.1', resolve));
  const mPort = mockYt.address().port;

  const prevApi = CFG.YT_API_BASE;
  const prevSug = CFG.YT_SUGGEST_URL;
  const prevKey = CFG.YT_API_KEY;
  const prevOmni = CFG.OMNIROUTE_BASE_URL;
  CFG.YT_API_BASE = 'http://127.0.0.1:' + mPort + '/yt/v3';
  CFG.YT_SUGGEST_URL = 'http://127.0.0.1:' + mPort + '/suggest';
  CFG.YT_API_KEY = 'mock-yt-api-key';
  CFG.OMNIROUTE_BASE_URL = 'http://127.0.0.1:' + mPort + '/omni/v1';
  clearYtOutlierCache();

  try {
    // 1) YouTube Autocomplete Suggest (0 kuota + cache)
    const sug1 = await req('/api/yt/suggest?q=dangdut&gl=ID&hl=id', { cookie: yCookie });
    assert.equal(sug1.status, 200);
    assert.equal(sug1.json.cached, false);
    assert.deepEqual(sug1.json.suggestions, ['dangdut koplo', 'dangdut hits 2026', 'dangdut terbaru']);

    const sug2 = await req('/api/yt/suggest?q=dangdut&gl=ID&hl=id', { cookie: yCookie });
    assert.equal(sug2.status, 200);
    assert.equal(sug2.json.cached, true);

    // 2) Outlier Search: Long (>20m) + This Month + Popularity + Max Subs 2000
    const out1 = await req('/api/yt/outlier-search', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'AI tutorial',
        duration: 'long',
        upload_date: 'this_month',
        order: 'viewCount',
        max_subs: 2000,
        min_views: 1000,
        region: 'ID',
      }),
    });
    assert.equal(out1.status, 200);
    assert.equal(out1.json.cached, false);
    assert.equal(out1.json.quota_cost, 102);
    assert.equal(out1.json.matched_count, 2, 'Hanya 2 channel <=2000 sub & >=20 menit yang boleh lolos');
    assert.equal(out1.json.items[0].video_id, 'vid-breakout-1');
    assert.equal(out1.json.items[1].video_id, 'vid-breakout-2');
    assert.ok(searchCalls[0].publishedAfter, 'upload_date=this_month wajib kirim publishedAfter');
    assert.equal(searchCalls[0].videoDuration, 'long');
    assert.equal(searchCalls[0].order, 'viewCount');

    // 3) Ubah max_subs -> 1500 & sort_by -> ratio: WAJIB pakai cache (0 unit kuota) & hanya ch-small-2 (900 sub) lolos!
    const out2 = await req('/api/yt/outlier-search', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'AI tutorial',
        duration: 'long',
        upload_date: 'this_month',
        order: 'viewCount',
        sort_by: 'ratio',
        max_subs: 1500,
        min_views: 1000,
        region: 'ID',
      }),
    });
    assert.equal(out2.status, 200);
    assert.equal(out2.json.cached, true);
    assert.equal(out2.json.quota_cost, 0);
    assert.equal(out2.json.matched_count, 1);
    assert.equal(out2.json.items[0].video_id, 'vid-breakout-2');
    assert.equal(out2.json.items[0].outlier_ratio, 94.4);

    // 4) Filter Shorts (<= 3 menit = 180 detik)
    const outShort = await req('/api/yt/outlier-search', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'retro motivation',
        duration: 'short',
        upload_date: 'this_month',
        order: 'viewCount',
        max_subs: 2000,
        min_views: 1000,
      }),
    });
    assert.equal(outShort.status, 200);
    assert.equal(outShort.json.matched_count, 1, 'Video 3m30s harus tersaring keluar dari mode Shorts <=3 menit');
    assert.equal(outShort.json.items[0].video_id, 'vid-short-ok');

    // 5) Simpan ke Bank Konten + tolak duplikat (409)
    const toBank = await req('/api/yt/outlier-to-bank', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'yt-askhila', video: out1.json.items[0] }),
    });
    assert.equal(toBank.status, 201);
    assert.equal(toBank.json.item.source_valid, true);
    assert.equal(toBank.json.item.source_url, 'https://www.youtube.com/watch?v=vid-breakout-1');

    const dupBank = await req('/api/yt/outlier-to-bank', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'yt-askhila', video: out1.json.items[0] }),
    });
    assert.equal(dupBank.status, 409);

    // 6) Kirim jadi Tugas ke Agen YT (vigay)
    const toTask = await req('/api/yt/outlier-to-task', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'yt-moodbyte', video: outShort.json.items[0] }),
    });
    assert.equal(toTask.status, 201);
    assert.equal(toTask.json.task.assigned_to, 'vigay');
    assert.match(toTask.json.task.description, /vid-short-ok/);

    // 7) Minta 3 Ide Adaptasi AI (OmniRoute)
    const aiAdapt = await req('/api/yt/outlier-ai-adapt', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'yt-moodbyte', video: out1.json.items[0] }),
    });
    assert.equal(aiAdapt.status, 200);
    assert.equal(aiAdapt.json.ideas.length, 3);
    assert.equal(aiAdapt.json.ideas[0].source_url, 'https://www.youtube.com/watch?v=vid-breakout-1');
  } finally {
    CFG.YT_API_BASE = prevApi;
    CFG.YT_SUGGEST_URL = prevSug;
    CFG.YT_API_KEY = prevKey;
    CFG.OMNIROUTE_BASE_URL = prevOmni;
    clearYtOutlierCache();
    mockYt.close();
  }
});

test('23. Pre-Upload Scheduled (YT & Blogger), Sync Edit/Reschedule/Cancel, Post-Publish Verify, Quota Guard, JIT Fallback, Auto-Retry + DM Jkowi, YT Validation & Outlier Deep Scan', async () => {
  const http = require('http');
  const { listMessages, updateDestination, getDestination } = require('./lib/store');
  const { preuploadJob, verifyScheduledPlatformJob, isEligibleForPreupload, executeJob } = require('./lib/worker');
  const { clearYtQuotaCache, recordYtQuota, getYtQuotaStatus } = require('./lib/yt-quota');
  const { clearYtAccess } = require('./lib/integrations');
  const { clearBloggerAccess } = require('./lib/blogger');
  const { clearYtOutlierCache } = require('./lib/yt-outlier');

  const yCookie = (await loginAs('yogi', 'yogi-pass')).cookie;
  const vCookie = (await loginAs('vigay', 'vigay-pass')).cookie;

  // 1) Rollout flag preupload_enabled: hanya yt-moodbyte aktif default; FB ditolak (Fase 2)
  assert.equal(getDestination('yt-moodbyte').preupload_enabled, true, 'yt-moodbyte harus preupload_enabled=true default');
  assert.equal(getDestination('yt-askhila').preupload_enabled, false, 'yt-askhila harus default false');
  assert.equal(getDestination('blogger-teknopedia').preupload_enabled, false, 'blogger-teknopedia harus default false');
  assert.equal(getDestination('fb-moodbyte').preupload_enabled, false, 'fb-moodbyte Fase 2 harus false');
  assert.equal((await req('/api/destinations/fb-moodbyte', {
    method: 'PATCH', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ preupload_enabled: true }),
  })).status, 400, 'Menyalakan preupload_enabled di Facebook harus ditolak 400 (Fase 2)');

  // 2) Tes Wajib #8: Validasi YouTube saat dibuat (judul > 100 char & long-form wajib thumbnail)
  const over100 = await req('/api/queue', {
    method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'yt-moodbyte',
      title: 'A'.repeat(101),
      initial_status: 'draft',
    }),
  });
  assert.equal(over100.status, 400);
  assert.match(over100.json.error, /100 karakter/i);

  const noThumbLong = await req('/api/queue', {
    method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'yt-askhila',
      title: 'Video Long-Form Tanpa Thumbnail',
      isShort: false,
      initial_status: 'draft',
    }),
  });
  assert.equal(noThumbLong.status, 400);
  assert.match(noThumbLong.json.error, /thumbnail wajib/i);

  // 3) Mock Server untuk YouTube Data API v3 + Blogger API v3 + Outlier multi-page Deep Scan
  const ytOps = [];
  const bloggerOps = [];
  let ytFailInit = false;
  let ytCurrentPrivacy = 'private';
  let ytCurrentUploadStatus = 'processed';
  let ytCurrentRejection = null;
  let bloggerCurrentStatus = 'SCHEDULED';
  let mockPort = 0;

  const mockSrv = http.createServer((mreq, mres) => {
    const u = new URL(mreq.url, 'http://127.0.0.1');
    const chunks = [];
    mreq.on('data', c => chunks.push(c));
    mreq.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (u.pathname === '/oauth/token') {
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({ access_token: 'mock-acc-token', expires_in: 3600 }));
      }
      // YouTube resumable init
      if (u.pathname === '/yt-upload/videos' && mreq.method === 'POST') {
        if (ytFailInit) {
          mres.writeHead(503, { 'Content-Type': 'application/json' });
          return mres.end(JSON.stringify({ error: { message: 'simulated yt upload outage' } }));
        }
        const meta = JSON.parse(bodyStr || '{}');
        ytOps.push({ op: 'insert_init', meta });
        mres.writeHead(200, { Location: 'http://127.0.0.1:' + mockPort + '/yt-upload/session/sess-1' });
        return mres.end('');
      }
      // YouTube resumable chunk upload
      if (u.pathname === '/yt-upload/session/sess-1' && mreq.method === 'PUT') {
        ytOps.push({ op: 'insert_chunk', bytes: Buffer.concat(chunks).length });
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({ id: 'yt-sched-vid-1' }));
      }
      // YouTube videos.update (sync edit / reschedule)
      if (u.pathname === '/yt-api/videos' && mreq.method === 'PUT') {
        const body = JSON.parse(bodyStr || '{}');
        ytOps.push({ op: 'update', body });
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({ id: body.id, snippet: body.snippet, status: body.status }));
      }
      // YouTube videos.delete (sync cancel)
      if (u.pathname === '/yt-api/videos' && mreq.method === 'DELETE') {
        ytOps.push({ op: 'delete', id: u.searchParams.get('id') });
        mres.writeHead(204);
        return mres.end();
      }
      // YouTube videos.list (verify scheduled live + outlier videos)
      if (u.pathname === '/yt-api/videos' && mreq.method === 'GET') {
        const ids = (u.searchParams.get('id') || '').split(',');
        if (ids.includes('yt-sched-vid-1')) {
          mres.writeHead(200, { 'Content-Type': 'application/json' });
          return mres.end(JSON.stringify({
            items: [{
              id: 'yt-sched-vid-1',
              snippet: { title: 'Updated Scheduled Short Title' },
              status: {
                privacyStatus: ytCurrentPrivacy,
                uploadStatus: ytCurrentUploadStatus,
                rejectionReason: ytCurrentRejection,
              },
              processingDetails: { processingStatus: 'succeeded' },
            }],
          }));
        }
        // Outlier multi-page videos
        const cat = {
          'p1-v1': { id: 'p1-v1', snippet: { title: 'Page 1 Video 2740 Sub', channelId: 'ch-2740', channelTitle: 'Ch 2740', publishedAt: new Date().toISOString() }, statistics: { viewCount: '430000', likeCount: '1000', commentCount: '50' }, contentDetails: { duration: 'PT25M0S' } },
          'p2-v1': { id: 'p2-v1', snippet: { title: 'Page 2 Small 1200 Sub', channelId: 'ch-1200', channelTitle: 'Ch 1200', publishedAt: new Date().toISOString() }, statistics: { viewCount: '75000', likeCount: '500', commentCount: '20' }, contentDetails: { duration: 'PT24M0S' } },
        };
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({ items: ids.map(i => cat[i]).filter(Boolean) }));
      }
      // Outlier multi-page search + channels
      if (u.pathname === '/yt-api/search' && mreq.method === 'GET') {
        const pt = u.searchParams.get('pageToken') || '';
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        if (!pt) {
          return mres.end(JSON.stringify({ nextPageToken: 'PAGE_2_TOK', items: [{ id: { videoId: 'p1-v1' } }] }));
        }
        return mres.end(JSON.stringify({ items: [{ id: { videoId: 'p2-v1' } }] }));
      }
      if (u.pathname === '/yt-api/channels' && mreq.method === 'GET') {
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({
          items: [
            { id: 'ch-2740', snippet: { title: 'Ch 2740' }, statistics: { subscriberCount: '2740', hiddenSubscriberCount: false } },
            { id: 'ch-1200', snippet: { title: 'Ch 1200' }, statistics: { subscriberCount: '1200', hiddenSubscriberCount: false } },
          ],
        }));
      }
      // Blogger API v3 (insert, publish, update, revert, delete, get + public URL)
      if (u.pathname === '/blogger/v3/blogs/8877665544332211/posts' && mreq.method === 'POST') {
        bloggerOps.push({ op: 'insert', query: u.search, body: JSON.parse(bodyStr || '{}') });
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({ id: 'bp-sched-1', status: 'DRAFT', url: 'http://127.0.0.1:' + mockPort + '/public-blog/bp-sched-1' }));
      }
      if (u.pathname === '/blogger/v3/blogs/8877665544332211/posts/bp-sched-1/publish' && mreq.method === 'POST') {
        bloggerOps.push({ op: 'publish', publishDate: u.searchParams.get('publishDate') });
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({ id: 'bp-sched-1', status: 'SCHEDULED', url: 'http://127.0.0.1:' + mockPort + '/public-blog/bp-sched-1' }));
      }
      if (u.pathname === '/blogger/v3/blogs/8877665544332211/posts/bp-sched-1/revert' && mreq.method === 'POST') {
        bloggerOps.push({ op: 'revert' });
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({ id: 'bp-sched-1', status: 'DRAFT' }));
      }
      if (u.pathname === '/blogger/v3/blogs/8877665544332211/posts/bp-sched-1' && mreq.method === 'PUT') {
        bloggerOps.push({ op: 'update', body: JSON.parse(bodyStr || '{}') });
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({ id: 'bp-sched-1', status: bloggerCurrentStatus, url: 'http://127.0.0.1:' + mockPort + '/public-blog/bp-sched-1' }));
      }
      if (u.pathname === '/blogger/v3/blogs/8877665544332211/posts/bp-sched-1' && mreq.method === 'GET') {
        mres.writeHead(200, { 'Content-Type': 'application/json' });
        return mres.end(JSON.stringify({ id: 'bp-sched-1', status: bloggerCurrentStatus, url: 'http://127.0.0.1:' + mockPort + '/public-blog/bp-sched-1' }));
      }
      if (u.pathname === '/blogger/v3/blogs/8877665544332211/posts/bp-sched-1' && mreq.method === 'DELETE') {
        bloggerOps.push({ op: 'delete' });
        mres.writeHead(204);
        return mres.end();
      }
      if (u.pathname === '/public-blog/bp-sched-1') {
        mres.writeHead(200, { 'Content-Type': 'text/html' });
        return mres.end('<html><body>Teknopedia Live</body></html>');
      }
      mres.writeHead(404);
      mres.end('{}');
    });
  });
  await new Promise(resolve => mockSrv.listen(0, '127.0.0.1', resolve));
  mockPort = mockSrv.address().port;

  const prev = {
    YT_API_BASE: CFG.YT_API_BASE,
    YT_UPLOAD_BASE: CFG.YT_UPLOAD_BASE,
    YT_TOKEN_URL: CFG.YT_TOKEN_URL,
    YT_CLIENT_ID: CFG.YT_CLIENT_ID,
    YT_CLIENT_SECRET: CFG.YT_CLIENT_SECRET,
    YT_MOODBYTE_REFRESH_TOKEN: CFG.YT_MOODBYTE_REFRESH_TOKEN,
    YT_API_KEY: CFG.YT_API_KEY,
    BLOGGER_API_BASE: CFG.BLOGGER_API_BASE,
    BLOGGER_TOKEN_URL: CFG.BLOGGER_TOKEN_URL,
    BLOGGER_REFRESH_TOKEN: CFG.BLOGGER_REFRESH_TOKEN,
    BLOGGER_BLOG_ID: CFG.BLOGGER_BLOG_ID,
  };
  CFG.YT_API_BASE = 'http://127.0.0.1:' + mockPort + '/yt-api';
  CFG.YT_UPLOAD_BASE = 'http://127.0.0.1:' + mockPort + '/yt-upload';
  CFG.YT_TOKEN_URL = 'http://127.0.0.1:' + mockPort + '/oauth/token';
  CFG.YT_CLIENT_ID = 'mock-cid';
  CFG.YT_CLIENT_SECRET = 'mock-csec';
  CFG.YT_MOODBYTE_REFRESH_TOKEN = 'mock-yt-ref';
  CFG.YT_API_KEY = 'mock-yt-key';
  CFG.BLOGGER_API_BASE = 'http://127.0.0.1:' + mockPort + '/blogger/v3';
  CFG.BLOGGER_TOKEN_URL = 'http://127.0.0.1:' + mockPort + '/oauth/token';
  CFG.BLOGGER_REFRESH_TOKEN = 'mock-blogger-ref';
  CFG.BLOGGER_BLOG_ID = '8877665544332211';
  clearYtAccess();
  clearBloggerAccess();
  clearYtQuotaCache();
  clearYtOutlierCache();

  try {
    // 4) Job pending_approval TIDAK boleh layak pre-upload sebelum di-approve!
    const sched15m = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const pendJobRes = await req('/api/queue', {
      method: 'POST', cookie: vCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
        target: 'yt-moodbyte',
        title: 'Scheduled Short Test 15m',
        caption: 'Initial caption',
        scheduled_at: sched15m,
        initial_status: 'pending_approval',
        force_slot: true,
      }),
    });
    assert.equal(pendJobRes.status, 201);
    const ytJobId = pendJobRes.json.job.id;
    assert.equal(isEligibleForPreupload(getJob(ytJobId)), false, 'Job pending_approval dilarang pre-upload');

    // Approve -> jalankan preuploadJob -> ter-upload private + publishAt -> status scheduled_on_platform!
    const appRes = await req('/api/jobs/' + ytJobId + '/approve', { method: 'POST', cookie: yCookie });
    assert.equal(appRes.status, 200);
    await new Promise(r => setTimeout(r, 120)); // tunggu triggerPreuploadAsync selesai
    let jAfterPre = getJob(ytJobId);
    if (jAfterPre.status === 'queued') jAfterPre = await preuploadJob(jAfterPre);
    assert.equal(jAfterPre.status, 'scheduled_on_platform');
    assert.equal(jAfterPre.platform_post_id, 'yt-sched-vid-1');
    assert.equal(jAfterPre.publish_at, sched15m);
    const insOp = ytOps.find(x => x.op === 'insert_init');
    assert.ok(insOp && insOp.meta.status.privacyStatus === 'private' && insOp.meta.status.publishAt === sched15m);

    // Cek kuota YouTube tercatat >= 1600 unit di GET /api/settings/yt-quota
    const qRes = await req('/api/settings/yt-quota', { cookie: yCookie });
    assert.equal(qRes.status, 200);
    assert.ok(qRes.json.used >= 1600);

    // 5) Tes Wajib #2 & #4: Edit caption & geser jadwal setelah ter-upload -> push videos.update ke YouTube!
    const shiftedIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const editSync = await req('/api/jobs/' + ytJobId, {
      method: 'PATCH', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Updated Scheduled Short Title',
        caption: 'Caption baru tersinkron ke YouTube',
        scheduled_at: shiftedIso,
        force_slot: true,
      }),
    });
    assert.equal(editSync.status, 200);
    assert.equal(editSync.json.job.publish_at, shiftedIso);
    const updOp = ytOps.find(x => x.op === 'update');
    assert.ok(updOp, 'Edit setelah pre-upload wajib memanggil YT videos.update');
    assert.equal(updOp.body.snippet.description, 'Caption baru tersinkron ke YouTube');
    assert.equal(updOp.body.status.publishAt, shiftedIso);
    assert.equal(updOp.body.status.privacyStatus, 'private');

    // 6) Tes Wajib #1: Verifikasi pasca-tayang -> YouTube sudah public -> scheduled_on_platform -> posted!
    ytCurrentPrivacy = 'public';
    const verified = await verifyScheduledPlatformJob(getJob(ytJobId), { forceFinal: true });
    assert.equal(verified.status, 'posted');
    assert.ok(verified.result && verified.result.url.includes('yt-sched-vid-1'));
    await req('/api/jobs/' + ytJobId, { method: 'DELETE', cookie: yCookie });

    // 7) Tes Wajib #3: Cancel job setelah ter-upload -> DELETE ke YouTube & status cancelled!
    const cancelJobRes = await req('/api/queue', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
        target: 'yt-moodbyte',
        title: 'Job Untuk Dibatalkan Di YT',
        scheduled_at: new Date(Date.now() + 45 * 60 * 1000).toISOString(),
        initial_status: 'queued',
        skip_auto_preupload: true,
        force_slot: true,
      }),
    });
    assert.equal(cancelJobRes.status, 201);
    const cId = cancelJobRes.json.job.id;
    await preuploadJob(getJob(cId));
    assert.equal(getJob(cId).status, 'scheduled_on_platform');
    const cancelRes = await req('/api/jobs/' + cId + '/cancel', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'batal tayang' }),
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.job.status, 'cancelled');
    assert.ok(ytOps.some(x => x.op === 'delete' && x.id === 'yt-sched-vid-1'), 'Cancel job wajib memanggil YT videos.delete');
    await req('/api/jobs/' + cId, { method: 'DELETE', cookie: yCookie });

    // 8) Tes Wajib #5: Pre-upload gagal terus -> fallback JIT + DM peringatan ke jkowi!
    ytFailInit = true;
    const fbJob = addJob({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'yt-moodbyte',
      title: 'Preupload Fallback JIT Test',
      scheduled_at: new Date(Date.now() + 40 * 60 * 1000).toISOString(),
    }, 'vigay', 'queued');
    const afterFail = await preuploadJob(fbJob, { forceFallback: true });
    assert.equal(afterFail.status, 'queued', 'Fallback JIT harus menjaga job tetap queued');
    assert.equal(afterFail.preupload_fallback_jit, true);
    assert.ok(listMessages().some(m => m.to === 'jkowi' && /fallback/i.test(m.subject) && m.body.includes(fbJob.id)), 'Peringatan fallback wajib dikirim via DM ke jkowi');
    await req('/api/jobs/' + fbJob.id, { method: 'DELETE', cookie: yCookie });
    ytFailInit = false;

    // 9) Quota Guard: saat kuota mendekati batas -> pre-upload ditunda (bukan gagal!)
    recordYtQuota('videos.insert', 7000, 'simulate_near_limit');
    const qGuardJob = addJob({
      file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
      target: 'yt-moodbyte',
      title: 'Quota Deferred Preupload',
      scheduled_at: new Date(Date.now() + 50 * 60 * 1000).toISOString(),
    }, 'vigay', 'queued');
    const deferred = await preuploadJob(qGuardJob);
    assert.equal(deferred.status, 'queued');
    assert.ok(deferred.preupload_deferred_reason && /kuota/i.test(deferred.preupload_deferred_reason));
    await req('/api/jobs/' + qGuardJob.id, { method: 'DELETE', cookie: yCookie });

    // 10) Tes Wajib #6: Blogger pre-upload terjadwal -> edit + reschedule -> verifikasi LIVE -> posted!
    updateDestination('blogger-teknopedia', { preupload_enabled: true });
    const bSched = new Date(Date.now() + 25 * 60 * 1000).toISOString();
    const bCreate = await req('/api/queue', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'blogger-teknopedia',
        title: 'Artikel Terjadwal Pre-Upload',
        content: '<p>Konten artikel terjadwal</p>',
        labels: ['AI'],
        scheduled_at: bSched,
        force_slot: true,
      }),
    });
    assert.equal(bCreate.status, 201);
    const bId = bCreate.json.job.id;
    assert.equal(bCreate.json.job.status, 'pending_approval');
    await req('/api/jobs/' + bId + '/approve', { method: 'POST', cookie: yCookie });
    await new Promise(r => setTimeout(r, 120));
    let bJob = getJob(bId);
    if (bJob.status === 'queued') bJob = await preuploadJob(bJob);
    assert.equal(bJob.status, 'scheduled_on_platform');
    assert.ok(bloggerOps.some(o => o.op === 'publish' && o.publishDate === bSched));

    // Edit & geser jadwal Blogger
    const bSched2 = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const bEdit = await req('/api/jobs/' + bId, {
      method: 'PATCH', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Artikel Terjadwal Diubah', scheduled_at: bSched2, force_slot: true }),
    });
    assert.equal(bEdit.status, 200);
    assert.ok(bloggerOps.some(o => o.op === 'update'));
    assert.ok(bloggerOps.some(o => o.op === 'revert'));
    assert.ok(bloggerOps.some(o => o.op === 'publish' && o.publishDate === bSched2));

    // Jam tayang tiba -> verifikasi publik HTTP 200 -> posted!
    bloggerCurrentStatus = 'LIVE';
    const bPosted = await verifyScheduledPlatformJob(getJob(bId), { forceFinal: true });
    assert.equal(bPosted.status, 'posted');
    await req('/api/jobs/' + bId, { method: 'DELETE', cookie: yCookie });
    updateDestination('blogger-teknopedia', { preupload_enabled: false });

    // 11) Tes Wajib #7: Gagal jaringan (fetch failed) -> auto-retry dengan backoff; jika akhirnya failed -> DM ke jkowi!
    const origFetch = global.fetch;
    CFG.FB_MOODBYTE_PAGE_TOKEN = 'mock-fb-tok';
    let netJobId = '';
    try {
      global.fetch = async () => { throw new TypeError('fetch failed'); };
      const netJob = addJob({
        file: 'videos/moodbyte-platformer/2026-12-05-test-video.mp4',
        target: 'fb-moodbyte',
        title: 'Simulasi ISP Flap Fetch Failed',
      }, 'vigay', 'queued');
      netJobId = netJob.id;
      const r1 = await executeJob(netJob, { maxRetries: 2, retryBackoffMs: 1000 });
      assert.equal(r1.status, 'queued', 'Gagal fetch failed pertama wajib auto-retry (queued)');
      assert.equal(r1.retry_count, 1);
      assert.ok(r1.retry_after);

      const r2 = await executeJob(r1, { maxRetries: 2, retryBackoffMs: 1000 });
      assert.equal(r2.status, 'queued');
      assert.equal(r2.retry_count, 2);

      // Percobaan ke-3 (habis jatah retry) -> akhirnya failed + DM WAJIB terkirim ke jkowi!
      const r3 = await executeJob(r2, { maxRetries: 2, retryBackoffMs: 1000 });
      assert.equal(r3.status, 'failed');
      const dmJkowi = listMessages().find(m => m.to === 'jkowi' && m.body.includes(netJob.id) && m.body.includes('fb-moodbyte') && /fetch failed/i.test(m.body));
      assert.ok(dmJkowi, 'Job akhirnya failed wajib kirim DM ke jkowi berisi job ID, destinasi, dan error');
    } finally {
      global.fetch = origFetch;
      delete CFG.FB_MOODBYTE_PAGE_TOKEN;
    }
    await req('/api/jobs/' + netJobId, { method: 'DELETE', cookie: yCookie });

    // 12) Upgrade YouTube Outlier: smallest_subs_scanned + near_matches saat 0 match + Deep Scan multi-page (pages=2)
    const nearRes = await req('/api/yt/outlier-search', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'dangdut deep test', duration: 'long', upload_date: 'this_month', order: 'viewCount', max_subs: 1500, min_views: 10000, pages: 1 }),
    });
    assert.equal(nearRes.status, 200);
    assert.equal(nearRes.json.matched_count, 0);
    assert.equal(nearRes.json.smallest_subs_scanned, 2740);
    assert.equal(nearRes.json.near_matches.length, 1);
    assert.equal(nearRes.json.near_matches[0].video_id, 'p1-v1');

    const deepRes = await req('/api/yt/outlier-search', {
      method: 'POST', cookie: yCookie, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'dangdut deep test', duration: 'long', upload_date: 'this_month', order: 'viewCount', max_subs: 1500, min_views: 10000, pages: 2 }),
    });
    assert.equal(deepRes.status, 200);
    assert.equal(deepRes.json.pages_fetched, 2);
    assert.equal(deepRes.json.matched_count, 1, 'Deep Scan halaman 2 wajib menemukan channel 1200 sub');
    assert.equal(deepRes.json.items[0].video_id, 'p2-v1');
  } finally {
    Object.assign(CFG, prev);
    clearYtAccess();
    clearBloggerAccess();
    clearYtQuotaCache();
    clearYtOutlierCache();
    mockSrv.close();
  }
});
