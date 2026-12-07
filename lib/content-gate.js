// Content Bank Quality Gate & Live Persib Fact Verifier (Zero npm dependencies)
// Enforces 7 quality gates before an idea enters Content Bank:
// 1) Factual claim verification (live Persib data + official competition naming)
// 2) Specific + dated trend source (forbids generic fabricated sources)
// 3) Confidence score (tinggi/sedang/rendah) + strict status workflow (unverified/idea/approved/task/rejected)
// 4) Destination rule & brand compliance (language, topic, forbidden themes like dangdut koplo for Askhila)
// 5) Anti-duplicate check against Content Bank (including rejected), active queue jobs, and posted videos
// 6) Live Persib standings & recent news fetch (I.League + Google News RSS) with explicit data_date
// 7) Hook & angle quality validation (length, anti-clickbait blacklist, concrete specificity)
'use strict';

const { fetchWithTimeout, todayWibStr } = require('./config');

const PERSIB_CACHE_TTL_MS = 30 * 60 * 1000;
let PERSIB_CACHE = { at: 0, data: null };

const CLICKBAIT_BLACKLIST = [
  'bikin emosi', 'auto nangis', 'gak nyangka', 'nggak nyangka', 'tidak nyangka',
  'wajib nonton', 'viral parah', 'merinding parah', 'bikin geleng', 'bikin kaget',
  'geger', 'heboh parah', 'shock', 'bikin merinding', 'auto merinding', 'parah banget',
  'bikin melongo', 'tak disangka', 'bikin nangis', 'must watch', 'you wont believe',
  "you won't believe", 'shocking truth',
];

const GENERIC_SOURCE_PATTERNS = [
  /tren pencarian tinggi/i,
  /pola performa tinggi/i,
  /pola analitik/i,
  /performa video terbaik/i,
  /minat audiens/i,
  /konsistensi pencarian/i,
  /pola emosi/i,
  /evergreen/i,
  /algoritma/i,
  /^umum$/i,
  /^general$/i,
  /^internal$/i,
  /^ai$/i,
];

const GENERIC_ANGLE_PATTERNS = [
  /cocok untuk (semua|siapa saja)/i,
  /bisa ditempel ke video apa saja/i,
  /motivasi harian (yang )?umum/i,
  /inspirasi (untuk|buat) semua orang/i,
  /konten menarik untuk penonton/i,
];

const ID_STOP_WORDS = new Set([
  'yang', 'dan', 'di', 'ke', 'dari', 'untuk', 'dengan', 'pada', 'adalah', 'ini', 'itu',
  'mengapa', 'bagaimana', 'saat', 'karena', 'tidak', 'akan', 'lebih', 'dalam', 'menjadi',
  'tetap', 'harus', 'bisa', 'juga', 'atau', 'oleh', 'sebagai', 'tentang', 'antara',
]);

const EN_COMMON_WORDS = new Set([
  'the', 'and', 'when', 'you', 'your', 'never', 'keep', 'without', 'every', 'still',
  'last', 'first', 'before', 'after', 'into', 'from', 'with', 'that', 'this', 'what',
  'why', 'how', 'even', 'alone', 'quiet', 'step', 'jump', 'climb', 'fall', 'rise', 'time',
]);

const TOKEN_STOP = new Set([
  'the', 'and', 'for', 'you', 'your', 'with', 'that', 'this', 'from', 'are', 'not',
  'yang', 'dan', 'untuk', 'dengan', 'dari', 'ini', 'itu', 'pada', 'atau', 'dalam',
  'di', 'ke', 'vs', 'video', 'shorts', 'short', 'analisis', 'persib', 'bandung', 'moodbyte',
]);

function decodeXml(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function normalizeTitleKey(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTopicTokens(s) {
  const words = normalizeTitleKey(s).split(' ').filter(w => w.length >= 3 && !TOKEN_STOP.has(w));
  return new Set(words);
}

function titleSimilarity(a, b) {
  const na = normalizeTitleKey(a);
  const nb = normalizeTitleKey(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ta = extractTopicTokens(na);
  const tb = extractTopicTokens(nb);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return inter / Math.min(ta.size, tb.size);
}

// Parse tabel klasemen HTML dari ileague.id (BRI Super League)
function parseILeagueStandingsHtml(html, sourceUrl) {
  const rows = [...String(html || '').matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
  const parsedRows = [];
  for (const r of rows) {
    const cells = [...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)]
      .map(c => decodeXml(c[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim());
    if (cells.length >= 3 && /^\d+$/.test(cells[0])) {
      parsedRows.push(cells);
    }
  }
  const totalTeams = parsedRows.length >= 10 ? parsedRows.length : 18;
  const persib = parsedRows.find(cells => /\bpersib\b/i.test(cells[1] || ''));
  if (!persib) return null;

  // Format penuh tabel (/table/index/...): [rank, team, played, W, D, L, GF, GA, GD, pts, form, next_match]
  if (persib.length >= 10 && /^\d+$/.test(persib[2]) && /^\d+$/.test(persib[9])) {
    const played = parseInt(persib[2], 10);
    return {
      rank: parseInt(persib[0], 10),
      team: persib[1],
      played,
      wins: parseInt(persib[3], 10),
      draws: parseInt(persib[4], 10),
      losses: parseInt(persib[5], 10),
      gf: parseInt(persib[6], 10),
      ga: parseInt(persib[7], 10),
      gd: parseInt(persib[8], 10),
      points: parseInt(persib[9], 10),
      form: persib[10] || '',
      next_match: (persib[11] || '').replace(/[">]+$/g, '').trim(),
      total_teams: totalTeams,
      total_weeks: (totalTeams - 1) * 2,
      second_half_start: totalTeams, // 18 tim -> putaran kedua mulai pekan ke-18
      source_name: 'I.League BRI Super League',
      source_url: sourceUrl || 'https://www.ileague.id/',
      data_date: todayWibStr(),
    };
  }
  // Format ringkas homepage: [rank, team, points]
  return {
    rank: parseInt(persib[0], 10),
    team: persib[1],
    played: null,
    wins: null,
    draws: null,
    losses: null,
    gf: null,
    ga: null,
    gd: null,
    points: parseInt(persib[2], 10),
    form: '',
    next_match: '',
    total_teams: totalTeams,
    total_weeks: (totalTeams - 1) * 2,
    second_half_start: totalTeams,
    source_name: 'I.League BRI Super League',
    source_url: sourceUrl || 'https://www.ileague.id/',
    data_date: todayWibStr(),
  };
}

async function fetchPersibGoogleNews(limit) {
  const max = Math.max(1, Math.min(10, limit || 6));
  try {
    const url = 'https://news.google.com/rss/search?q=Persib+Bandung+when:7d&hl=id&gl=ID&ceid=ID:id';
    const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'KontenHub/1.0' } }, 8000);
    if (!r.ok) return [];
    const xml = await r.text();
    const out = [];
    const reItem = /<item>([\s\S]*?)<\/item>/gi;
    let m;
    while ((m = reItem.exec(xml)) !== null && out.length < max) {
      const blk = m[1];
      const tM = /<title>([\s\S]*?)<\/title>/i.exec(blk);
      const lM = /<link>([\s\S]*?)<\/link>/i.exec(blk);
      const dM = /<pubDate>([\s\S]*?)<\/pubDate>/i.exec(blk);
      const sM = /<source[^>]*>([\s\S]*?)<\/source>/i.exec(blk);
      const title = tM ? decodeXml(tM[1]) : '';
      if (!title) continue;
      const pubDateRaw = dM ? decodeXml(dM[1]) : '';
      let pubDate = todayWibStr();
      if (pubDateRaw) {
        const dt = new Date(pubDateRaw);
        if (!isNaN(dt.getTime())) pubDate = new Date(dt.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
      }
      out.push({
        title,
        url: lM ? decodeXml(lM[1]) : url,
        source: sM ? decodeXml(sM[1]) : 'Google News ID',
        date: pubDate,
      });
    }
    return out;
  } catch (e) {
    return [];
  }
}

async function fetchPersibLiveFacts(forceRefresh) {
  const now = Date.now();
  if (!forceRefresh && PERSIB_CACHE.data && (now - PERSIB_CACHE.at) < PERSIB_CACHE_TTL_MS) {
    return PERSIB_CACHE.data;
  }
  const today = todayWibStr();
  let standings = null;
  try {
    const rHome = await fetchWithTimeout('https://www.ileague.id/', { headers: { 'User-Agent': 'Mozilla/5.0' } }, 9000);
    if (rHome.ok) {
      const homeHtml = await rHome.text();
      const tblMatch = homeHtml.match(/href=["']([^"']*\/table\/index\/BRI_SUPER_LEAGUE[^"']*)["']/i);
      if (tblMatch) {
        const tblUrl = tblMatch[1].startsWith('http') ? tblMatch[1] : ('https://www.ileague.id/' + tblMatch[1].replace(/^\/+/, ''));
        try {
          const rTbl = await fetchWithTimeout(tblUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 9000);
          if (rTbl.ok) {
            standings = parseILeagueStandingsHtml(await rTbl.text(), tblUrl);
          }
        } catch (e) {}
      }
      if (!standings) {
        standings = parseILeagueStandingsHtml(homeHtml, 'https://www.ileague.id/');
      }
    }
  } catch (e) {}

  const news = await fetchPersibGoogleNews(6);
  const data = {
    fetched_at: new Date().toISOString(),
    data_date: today,
    standings,
    news,
    available: !!(standings || news.length),
  };
  PERSIB_CACHE = { at: now, data };
  return data;
}

function isSourceGeneric(sourceName) {
  const s = String(sourceName || '').trim();
  if (!s || s.length < 4) return true;
  return GENERIC_SOURCE_PATTERNS.some(re => re.test(s));
}

function detectLanguageRough(text) {
  const words = normalizeTitleKey(text).split(' ').filter(Boolean);
  if (!words.length) return 'unknown';
  let idHits = 0;
  let enHits = 0;
  for (const w of words) {
    if (ID_STOP_WORDS.has(w)) idHits++;
    if (EN_COMMON_WORDS.has(w)) enHits++;
  }
  if (idHits >= 2 && idHits > enHits) return 'id';
  if (enHits >= 2 && enHits > idHits) return 'en';
  if (idHits > 0 && enHits === 0) return 'id';
  if (enHits > 0 && idHits === 0) return 'en';
  return 'unknown';
}

function detectFactualClaims(text) {
  const s = String(text || '');
  const claims = [];
  if (/puncak\s+klasemen|pemuncak\s+klasemen|posisi\s+(pertama|1\b|#1)|peringkat\s+(pertama|1\b|#1)|memimpin\s+klasemen/i.test(s)) {
    claims.push({ type: 'rank_first' });
  }
  const rankM = /(?:peringkat|posisi|urutan|rank)\s*(?:ke-?|#)?\s*(\d{1,2})\b/i.exec(s);
  if (rankM) {
    claims.push({ type: 'rank_exact', value: parseInt(rankM[1], 10) });
  }
  if (/putaran\s+(kedua|ke-?2)/i.test(s)) {
    claims.push({ type: 'second_half' });
  }
  const ptsM = /\b(\d{1,3})\s*poin\b/i.exec(s);
  if (ptsM) {
    claims.push({ type: 'points_exact', value: parseInt(ptsM[1], 10) });
  }
  const gpM = /\b(\d{1,2})\s*(?:laga|pertandingan|pekan)\b/i.exec(s);
  if (gpM) {
    claims.push({ type: 'played_exact', value: parseInt(gpM[1], 10) });
  }
  const scoreM = /\b(\d{1,2})\s*[-:]\s*(\d{1,2})\b/.exec(s);
  if (scoreM && !/\b(?:16:9|9:16|0?\d:[0-5]\d)\b/.test(scoreM[0])) {
    claims.push({ type: 'score', value: scoreM[0] });
  }
  if (/\b(?:rekor|tak\s+terkalahkan|unbeaten|top\s+skor|hattrick|hat-trick|juara\s+liga|juara\s+bertahan)\b/i.test(s)) {
    claims.push({ type: 'record_or_title' });
  }
  if (/\bafc\s+champions\s+league\b(?!\s+two\b)/i.test(s)) {
    claims.push({ type: 'wrong_acl_name' });
  }
  return claims;
}

// Evaluasi 7 gerbang kualitas sebelum ide disimpan ke Bank Konten
function evaluateContentIdea(rawIdea, ctx) {
  ctx = ctx || {};
  const title = String(rawIdea.title || '').trim();
  const hook = String(rawIdea.hook || '').trim();
  const angle = String(rawIdea.angle || '').trim();
  const why = String(rawIdea.why_trending || '').trim();
  const target = String(rawIdea.target || 'umum').trim();
  const destRule = ctx.destRule || null;
  const persibFacts = ctx.persibFacts || null;
  const existingBank = Array.isArray(ctx.existingBank) ? ctx.existingBank : [];
  const existingJobs = Array.isArray(ctx.existingJobs) ? ctx.existingJobs : [];
  const today = todayWibStr();

  const sourceName = String(rawIdea.source_name || rawIdea.source_trend || '').trim();
  const sourceUrl = String(rawIdea.source_url || '').trim();
  const researchDate = String(rawIdea.research_date || rawIdea.data_date || '').trim();
  const dataDate = String(rawIdea.data_date || (persibFacts && persibFacts.data_date) || researchDate || '').trim();

  const combinedText = [title, hook, angle, why].join(' ');
  const rejectReasons = [];
  const warnings = [];
  let factStatus = 'no_claim'; // 'verified' | 'unverified' | 'false' | 'no_claim'

  // --- Gate 4: Penegakan rule per destinasi & larangan brand ---
  const isAskhila = target === 'yt-askhila' || /askhila/i.test(target);
  const isMoodbyte = target === 'yt-moodbyte' || target === 'fb-moodbyte' || /moodbyte/i.test(target);
  if (isAskhila) {
    if (/\b(koplo|dangdut)\b/i.test(combinedText)) {
      rejectReasons.push('tidak sesuai brand: Askhila Media sudah tidak memproduksi konten dangdut/koplo');
    }
    const langDet = detectLanguageRough(title);
    if (langDet === 'en') {
      rejectReasons.push('tidak sesuai rule destinasi: judul yt-askhila wajib Bahasa Indonesia');
    }
    if (!/persib|bobotoh|maung\s+bandung|bri\s+super\s+league|acl\s+two/i.test(combinedText)) {
      warnings.push('topik yt-askhila sebaiknya spesifik membahas Persib Bandung');
    }
  }
  if (isMoodbyte) {
    const langDet = detectLanguageRough(title);
    if (langDet === 'id') {
      rejectReasons.push('tidak sesuai rule destinasi: judul MoodByte wajib Bahasa Inggris (ditemukan Bahasa Indonesia)');
    }
    const strippedNeg = combinedText.replace(/\b(?:without|no|tanpa)\s+(?:any\s+)?(?:voice\s*over|voiceover|dialog(?:ue)?|narration|wawancara)\b/gi, '');
    if (/\b(voiceover|voice\s+over|wawancara|dialog|persib|koplo)\b/i.test(strippedNeg)) {
      rejectReasons.push('tidak sesuai brand MoodByte: tema harus motivasi platformer retro visual + SFX tanpa dialog/voiceover');
    }
  }
  if (destRule && destRule.language === 'en' && !isMoodbyte && detectLanguageRough(title) === 'id') {
    rejectReasons.push('tidak sesuai rule destinasi: judul wajib Bahasa Inggris');
  }
  if (destRule && destRule.language === 'id' && !isAskhila && detectLanguageRough(title) === 'en') {
    rejectReasons.push('tidak sesuai rule destinasi: judul wajib Bahasa Indonesia');
  }
  const isBloggerTekno = target === 'blogger-teknopedia' || /teknopedia/i.test(target);
  if (isBloggerTekno) {
    if (detectLanguageRough(title) === 'en') {
      rejectReasons.push('tidak sesuai rule destinasi: judul Teknopedia wajib Bahasa Indonesia');
    }
    if (!/ai|teknologi|tutorial|aplikasi|digital|laptop|hp|android|windows|linux|gratis|tools?|internet|prompt|agent|coding|web|software|game|free\s*fire/i.test(combinedText)) {
      warnings.push('topik Teknopedia sebaiknya fokus pada teknologi praktis, AI, atau tutorial digital');
    }
  }

  // --- Gate 7: Kualitas Hook & Angle + Larangan Clickbait ---
  const lowerCombined = combinedText.toLowerCase();
  const hitClickbait = CLICKBAIT_BLACKLIST.find(cb => lowerCombined.includes(cb));
  if (hitClickbait) {
    rejectReasons.push('clickbait terlarang: mengandung frasa "' + hitClickbait + '"');
  }
  if (hook) {
    const hookWords = hook.split(/\s+/).filter(Boolean);
    if (hook.length > 65 || hookWords.length > 9) {
      warnings.push('hook terlalu panjang (' + hookWords.length + ' kata / ' + hook.length + ' karakter; ideal 2-7 kata tajam)');
    }
  }
  if (angle) {
    if (angle.length < 30) {
      warnings.push('angle terlalu singkat/kurang spesifik (minimal 30 karakter menjelaskan bahasan & daya tarik)');
    }
    if (GENERIC_ANGLE_PATTERNS.some(re => re.test(angle))) {
      rejectReasons.push('angle terlalu generik: wajib menjelaskan bahasan spesifik, bukan kalimat motivasi umum');
    }
  } else {
    warnings.push('angle kosong: wajib menjelaskan topik spesifik & alasan menarik');
  }

  // --- Gate 1 & 6: Cek Fakta & Verifikasi Live Persib ---
  const claims = detectFactualClaims(combinedText);
  const isPersibTopic = isAskhila || /\b(persib|maung\s+bandung|bobotoh)\b/i.test(combinedText);
  const st = persibFacts && persibFacts.standings ? persibFacts.standings : null;
  const newsArr = persibFacts && Array.isArray(persibFacts.news) ? persibFacts.news : [];

  if (claims.length > 0) {
    let anyFalse = false;
    let allVerified = true;
    for (const c of claims) {
      if (c.type === 'wrong_acl_name') {
        anyFalse = true;
        rejectReasons.push('fakta salah: nama kompetisi resmi adalah "AFC Champions League Two" (ACL Two), bukan "AFC Champions League"');
      } else if (isPersibTopic && st) {
        if (c.type === 'rank_first') {
          if (st.rank !== 1) {
            anyFalse = true;
            rejectReasons.push('fakta salah: Persib peringkat #' + st.rank + ' (' + st.points + ' poin per ' + st.data_date + '), bukan puncak klasemen');
          }
        } else if (c.type === 'rank_exact') {
          if (c.value !== st.rank) {
            anyFalse = true;
            rejectReasons.push('fakta salah: klasemen Persib per ' + st.data_date + ' adalah peringkat #' + st.rank + ', bukan #' + c.value);
          }
        } else if (c.type === 'second_half') {
          if (st.played != null && st.played < st.second_half_start) {
            anyFalse = true;
            rejectReasons.push('fakta salah: Persib baru main ' + st.played + ' laga (putaran kedua baru mulai pekan ke-' + st.second_half_start + ')');
          } else if (st.played == null) {
            allVerified = false;
          }
        } else if (c.type === 'points_exact') {
          if (st.points != null && c.value !== st.points) {
            anyFalse = true;
            rejectReasons.push('fakta salah: poin Persib per ' + st.data_date + ' adalah ' + st.points + ' poin, bukan ' + c.value + ' poin');
          }
        } else if (c.type === 'played_exact') {
          if (st.played != null && Math.abs(c.value - st.played) > 1) {
            anyFalse = true;
            rejectReasons.push('fakta salah: Persib baru memainkan ' + st.played + ' laga per ' + st.data_date + ', bukan ' + c.value);
          } else if (st.played == null) {
            allVerified = false;
          }
        } else if (c.type === 'score') {
          // Cocokkan skor ke judul berita Persib 7 hari terakhir
          const matchedNews = newsArr.some(n => String(n.title || '').includes(c.value) || String(n.title || '').includes(c.value.split(/[-:]/).reverse().join('-')));
          if (!matchedNews) allVerified = false;
        } else {
          // record_or_title tanpa bukti live
          if (!sourceUrl && !newsArr.length) allVerified = false;
        }
      } else {
        // Ada klaim faktual spesifik tapi tidak ada data live pembanding
        allVerified = false;
      }
    }
    if (anyFalse) {
      factStatus = 'false';
    } else if (allVerified) {
      factStatus = 'verified';
    } else {
      factStatus = 'unverified';
      warnings.push('mengandung klaim faktual yang belum dapat diverifikasi dari sumber live');
    }
  }

  // --- Gate 2: Sumber Tren Wajib Spesifik + Bertanggal ---
  const hasValidDate = /^\d{4}-\d{2}-\d{2}$/.test(researchDate);
  const sourceGeneric = isSourceGeneric(sourceName);
  const sourceValid = !sourceGeneric && hasValidDate;
  if (sourceGeneric) {
    warnings.push('sumber tren tidak spesifik / generik ("' + (sourceName || 'kosong') + '") — confidence diturunkan menjadi rendah');
  }
  if (!hasValidDate) {
    warnings.push('tanggal riset tidak spesifik (format wajib YYYY-MM-DD)');
  }
  if (isPersibTopic && !dataDate) {
    warnings.push('ide Persib wajib mencantumkan tanggal data yang dipakai');
  }

  // --- Gate 5: Anti-Duplikat (Bank Konten termasuk rejected + Antrean + Video Terposting) ---
  let duplicateOf = null;
  for (const b of existingBank) {
    if (b.target && target && b.target !== target && target !== 'umum') continue;
    const sim = titleSimilarity(title, b.title);
    if (sim >= 0.6) {
      duplicateOf = {
        type: b.status === 'rejected' ? 'bank_rejected' : 'bank',
        id: b.id,
        title: b.title,
        status: b.status,
        reject_reason: b.reject_reason || '',
        similarity: Number(sim.toFixed(2)),
      };
      break;
    }
  }
  if (!duplicateOf) {
    for (const j of existingJobs) {
      if (j.target && target && j.target !== target && target !== 'umum') continue;
      if (!['queued', 'pending_approval', 'draft', 'posting', 'posted'].includes(j.status)) continue;
      const sim = titleSimilarity(title, j.title || j.file);
      if (sim >= 0.6) {
        duplicateOf = {
          type: j.status === 'posted' ? 'posted_video' : 'queue_job',
          id: j.id,
          title: j.title || j.file,
          status: j.status,
          similarity: Number(sim.toFixed(2)),
        };
        break;
      }
    }
  }
  if (duplicateOf) {
    rejectReasons.push('duplikat dengan ' + duplicateOf.type + ' (' + duplicateOf.id + ': "' + duplicateOf.title + '")');
  }

  // --- Gate 3: Hitung Confidence & Status Final ---
  let status = 'idea';
  let confidence = 'tinggi';
  let rejectReason = '';

  if (rejectReasons.length > 0) {
    status = 'rejected';
    confidence = 'rendah';
    rejectReason = rejectReasons.join('; ');
  } else if (factStatus === 'unverified') {
    status = 'unverified';
    confidence = 'rendah';
  } else if (!sourceValid) {
    status = 'idea';
    confidence = 'rendah';
  } else if (warnings.length > 0 || !sourceUrl) {
    status = 'idea';
    confidence = (sourceValid && (sourceUrl || factStatus === 'verified') && warnings.length === 0) ? 'tinggi' : 'sedang';
  } else {
    status = 'idea';
    confidence = 'tinggi';
  }

  return {
    accepted_as_ready: status === 'idea' && confidence !== 'rendah',
    is_duplicate: !!duplicateOf,
    duplicate_of: duplicateOf,
    status,
    confidence,
    fact_status: factStatus,
    source_valid: sourceValid,
    source_name: sourceName,
    source_url: sourceUrl,
    research_date: hasValidDate ? researchDate : today,
    data_date: dataDate || (hasValidDate ? researchDate : today),
    reject_reason: rejectReason,
    warnings,
    flags: rejectReasons.concat(warnings),
  };
}

module.exports = {
  CLICKBAIT_BLACKLIST,
  GENERIC_SOURCE_PATTERNS,
  parseILeagueStandingsHtml,
  fetchPersibGoogleNews,
  fetchPersibLiveFacts,
  isSourceGeneric,
  detectFactualClaims,
  titleSimilarity,
  evaluateContentIdea,
};
