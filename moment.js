// "Having a Moment" playlist
// Which of your favourite songs are suddenly being played more around the world?
//
// 1. Reads every song from the weekly Bangers ranking (A-List, B-List, Year Faves)
// 2. Saves each song's Deezer rank (a "snapshot") to the private data repo. Deezer's rank
//    is a 0-1,000,000 popularity score, updated daily from streams; its API is free, no key.
//    Songs are matched by ISRC (saved in the ranking by weekly.js), falling back to an artist + title search.
// 3. Compares each song's latest rank with its average rank over the weeks before
//    (1.5 to 28.5 days earlier), and ranks songs by that rise
// 4. Rebuilds the Having a Moment playlist with every song, biggest risers first.
//    Songs without enough history yet go at the end, by current rank.
//    Until any song has enough history, the whole playlist is ordered by current rank.
//
// The score is a cushioned percentage change, so a jump at the bottom of the scale
// doesn't beat a real revival:
//   score = ln( (rank now + CUSHION) / (rank before + CUSHION) )
//
// MODE=snapshot only saves the ranks (used midweek).
// MODE=build (default) saves a snapshot and rebuilds the playlist.
// MODE=standin saves a snapshot and orders the playlist by current rank only.
// (Last.fm play counts were used until Dec 2026, when Last.fm put them behind its Pro plan.)

const fs = require('fs');
const path = require('path');
const { createClient, replacePlaylist } = require('./lib/spotify');
const { Deezer } = require('./lib/deezer');

// ---- Tune here ----
const CUSHION = 20000;         // rank points added to both sides, damps the noisy low end
const MIN_GAP_DAYS = 1.5;      // "before" snapshots must be at least this much older than the latest
const BASELINE_DAYS = 28.5;    // ...and at most this old
const KEEP_DAYS = 70;          // snapshot history kept
const RECHECK_DAYS = 30;       // retry songs not found on Deezer after this long
const WORKERS = 4;             // parallel Deezer lookups (the client keeps them under its rate limit)

const DAY = 86400000;
const MODE = (process.env.MODE || 'build').toLowerCase();
const PLAYLIST = process.env.MOMENT_PLAYLIST_ID;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'history');
const RANKING_FILE = path.join(DATA_DIR, 'bangers-ranking.csv');
const HISTORY_FILE = path.join(DATA_DIR, 'deezer-ranks.json');
const REPORT_FILE = path.join(DATA_DIR, 'moment-report.md');

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter(r => r.length === head.length).map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

// "Song - Remastered 2011" / "Song (feat. X)" → "Song", for a second try on Last.fm
function cleanTitle(s) {
  return s
    .replace(/\s+-\s+.*\b(remaster\w*|version|edit|mix|live|mono|stereo|from|feat\.?|with|single|radio|acoustic|demo)\b.*$/i, '')
    .replace(/\s*[([][^)\]]*\b(feat\.?|ft\.?|with|remaster\w*|version|edit|from)\b[^)\]]*[)\]]/gi, '')
    .replace(/\s*\[[^\]]*\]/g, '')
    .trim();
}

// ISRC for a Spotify track (only needed when the ranking file has none), or null
async function spotifyIsrc(api, uri) {
  if (!api) return null;
  try {
    const res = await Promise.race([api.getTrack(uri.split(':').pop()),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 15000))]);
    return (res.body.external_ids && res.body.external_ids.isrc) || null;
  } catch (e) {
    return null;
  }
}

async function snapshot(dz, songs, history) {
  const now = Date.now();
  let found = 0, missing = 0, failed = 0, matched = 0;
  let api = null, apiPromise = null, done = 0, next = 0;
  const getApi = () => apiPromise || (apiPromise = createClient().catch(e => {
    console.log(`Spotify unavailable, matching by search only: ${e.message}`); return null; }));
  async function one(s) {
    const h = history[s.uri] || (history[s.uri] = { n: s.song, a: s.artist, s: [] });
    if (h.none && now - h.none < RECHECK_DAYS * DAY) { missing++; return; }
    let r;
    if (h.dz) r = await dz.track(h.dz);
    if (!h.dz || r === null) {                       // new song, or its Deezer entry vanished
      const isrc = s.isrc || await spotifyIsrc(await getApi(), s.uri);
      r = isrc ? await dz.byIsrc(isrc) : null;
      let how = 'isrc';
      if (!r && r !== undefined) {
        how = 'search';
        r = await dz.search(s.artist, s.song);
        const clean = cleanTitle(s.song);
        if (r === null && clean && clean !== s.song) r = await dz.search(s.artist, clean);
      }
      if (r) {
        if (h.dz && h.dz !== r.id) h.s = [];       // different Deezer entry: start its history again
        h.dz = r.id; h.m = how; delete h.none; matched++;
      }
    }
    if (r === undefined) { failed++; return; }
    if (r === null) { missing++; h.none = now; delete h.dz; h.s = []; return; }
    h.s.push([now, r.rank]);
    found++;
  }
  async function worker() {
    while (next < songs.length) {
      await one(songs[next++]);
      if (++done % 500 === 0) console.log(`…${done}/${songs.length} songs (${dz.calls} Deezer requests)`);
    }
  }
  await Promise.all(Array.from({ length: WORKERS }, worker));
  // forget old snapshots and songs no longer in the lists
  const keep = new Set(songs.map(s => s.uri));
  for (const [uri, h] of Object.entries(history)) {
    h.s = h.s.filter(x => now - x[0] <= KEEP_DAYS * DAY);
    if (!keep.has(uri) || (!h.s.length && !h.none)) delete history[uri];
  }
  console.log(`Deezer snapshot: ${found} songs ranked (${matched} newly matched), ${missing} not on Deezer, ${failed} failed (${dz.calls} requests)`);
  if (songs.length && !found) throw new Error('No Deezer ranks could be read, so nothing was saved');
  return { found, missing, failed };
}

// Latest rank vs the average rank before it, or null if there isn't enough history yet
function momentum(snaps) {
  const s = [...snaps].sort((a, b) => a[0] - b[0]);
  if (s.length < 2) return null;
  const L = s[s.length - 1];
  const base = s.filter(x => L[0] - x[0] >= MIN_GAP_DAYS * DAY && L[0] - x[0] <= BASELINE_DAYS * DAY);
  if (!base.length) return null;
  const before = base.reduce((t, x) => t + x[1], 0) / base.length;
  const now = L[1];
  return {
    now, before,
    score: Math.log((now + CUSHION) / (before + CUSHION)),
    change: before > 0 ? now / before - 1 : null,
    days: (L[0] - base[0][0]) / DAY
  };
}

function fmtPct(c) { return c === null ? 'new' : `${c >= 0 ? '+' : ''}${(c * 100).toFixed(1)}%`; }
const fmt = n => Math.round(n).toLocaleString('en');

async function main() {
  if (!fs.existsSync(RANKING_FILE)) throw new Error('bangers-ranking.csv not found — run weekly.js first');

  const songs = parseCsv(fs.readFileSync(RANKING_FILE, 'utf8'))
    .filter(r => r.track_uri && r.song)
    .map(r => ({ uri: r.track_uri, song: r.song, artist: (r.artists || '').split(';')[0].trim(), isrc: r.isrc || '' }));
  let history = {};
  try { history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch (e) { /* first run */ }

  const dz = new Deezer();
  const stats = await snapshot(dz, songs, history);
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(history));
  if (MODE === 'snapshot') return;

  const latest = s => { const h = history[s.uri]; return h && h.s.length ? h.s[h.s.length - 1][1] : -1; };
  const scored = [];
  if (MODE !== 'standin') {
    for (const s of songs) {
      const h = history[s.uri];
      const m = h && momentum(h.s);
      if (m) scored.push({ ...s, ...m });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const ranked = new Set(scored.map(s => s.uri));
  const rest = songs.filter(s => !ranked.has(s.uri)).sort((a, b) => latest(b) - latest(a));
  const picks = [...scored, ...rest];

  if (PLAYLIST && picks.length) await replacePlaylist(await createClient(), PLAYLIST, picks.map(s => s.uri));

  const lines = [`# Having a Moment — ${new Date().toISOString().slice(0, 10)}`, ''];
  if (!scored.length) {
    lines.push(`Not enough Deezer history yet to measure risers (${stats.found} songs snapshotted; it needs a snapshot at least ${MIN_GAP_DAYS} days old). For now the playlist is ordered by current Deezer rank, most popular first.`, '',
      '| # | Song | Artist | Deezer rank |', '|---|---|---|---|');
    rest.forEach((s, i) => lines.push(`| ${i + 1} | ${s.song} | ${s.artist} | ${latest(s) < 0 ? '–' : fmt(latest(s))} |`));
    console.log(`Not enough history yet; ${picks.length} songs ordered by current Deezer rank`);
  } else {
    lines.push(`Each song's latest Deezer rank (0–1,000,000, from streams) against its average over the previous ${scored[0].days.toFixed(1)} days. Cushion: ${fmt(CUSHION)}.`, '',
      '| # | Song | Artist | Rank now | Before | Change |', '|---|---|---|---|---|---|');
    scored.forEach((s, i) => lines.push(`| ${i + 1} | ${s.song} | ${s.artist} | ${fmt(s.now)} | ${fmt(s.before)} | ${fmtPct(s.change)} |`));
    console.log(`Having a Moment: ${picks.length} songs in the playlist, ${scored.length} ranked by rise`);
  }
  fs.writeFileSync(REPORT_FILE, lines.join('\n') + '\n');
}

main().catch(e => { console.error(e); process.exit(1); });
