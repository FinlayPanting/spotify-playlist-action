// "Having a Moment" playlist
// Which of your favourite songs are suddenly being played more around the world?
//
// 1. Reads every song from the weekly Bangers ranking (A-List, B-List, Year Faves)
// 2. Saves each song's total Last.fm play count (a "snapshot") to the private data repo
// 3. Compares how fast plays grew recently (last ~7 days) with how fast they grew
//    before that (up to 4 weeks), and ranks songs by that rise
// 4. Rebuilds the Having a Moment playlist with every song, biggest breakouts first
//    (songs without enough history yet go at the end, in Bangers order)
//
// The score is a cushioned percentage change, so a song going from 3 to 30 plays
// doesn't beat a real revival:
//   score = ln( (plays per week now + CUSHION) / (plays per week before + CUSHION) )
//
// MODE=standin fills the playlist from Last.fm's current top-track charts (a one-off
// stand-in until there's enough snapshot history).
// MODE=snapshot only saves the play counts (used midweek and to start the history).
// MODE=build (default) saves a snapshot and rebuilds the playlist if there's enough history.

const fs = require('fs');
const path = require('path');
const { createClient, replacePlaylist } = require('./lib/spotify');
const { LastFm } = require('./lib/lastfm');

// ---- Tune here ----
const CUSHION = 50;            // plays per week added to both sides, damps tiny numbers
const RECENT_DAYS = 7.5;       // "now" window (snapshots up to this old)
const BASELINE_DAYS = 28.5;    // "before" window
const KEEP_DAYS = 70;          // snapshot history kept
const WORKERS = 2;             // parallel Last.fm requests (each spaced 250ms) ≈ 4/second

const DAY = 86400000;
const MODE = (process.env.MODE || 'build').toLowerCase();
const PLAYLIST = process.env.MOMENT_PLAYLIST_ID;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'history');
const RANKING_FILE = path.join(DATA_DIR, 'bangers-ranking.csv');
const HISTORY_FILE = path.join(DATA_DIR, 'lastfm-plays.json');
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

// Last.fm decodes names twice, so a literal "+" must be sent as %2B (which becomes %252B on the wire)
const plusSafe = s => s.replace(/\+/g, '%2B');

async function getPlays(lf, artist, title) {
  const d = await lf.call('track.getInfo', { artist: plusSafe(artist), track: plusSafe(title) });
  if (d === undefined) return undefined;                          // request failed
  const t = d && d.track;
  if (!t || t.playcount === undefined) return null;               // not on Last.fm
  return { plays: Number(t.playcount) || 0, listeners: Number(t.listeners) || 0 };
}

async function snapshot(lf, songs, history) {
  const now = Date.now();
  let found = 0, missing = 0, failed = 0, i = 0;
  async function worker() {
    while (i < songs.length && !lf.blocked['track.getInfo']) {
      const s = songs[i++];
      const h = history[s.uri] || (history[s.uri] = { n: s.song, a: s.artist, s: [] });
      let r;
      if (h.q) r = await getPlays(lf, s.artist, h.q);             // the title that worked last time
      if (r == null || (r.plays < 1000 && cleanTitle(s.song) !== h.q)) {
        const before = h.q;
        r = await getPlays(lf, s.artist, s.song);
        h.q = s.song;
        const clean = cleanTitle(s.song);
        // a tiny or missing count usually means a mislabelled copy; try the plain title and keep the bigger one
        if ((r === null || (r && r.plays < 1000)) && clean && clean !== s.song) {
          const r2 = await getPlays(lf, s.artist, clean);
          if (r2 && (!r || r2.plays > r.plays)) { r = r2; h.q = clean; }
        }
        if (before && before !== h.q) h.s = [];      // different Last.fm entry: start its history again
      }
      if (r === undefined) { failed++; continue; }
      if (r === null) { missing++; delete h.q; continue; }
      h.s.push([now, r.plays, r.listeners]);
      found++;
    }
  }
  await Promise.all(Array.from({ length: WORKERS }, worker));
  // forget old snapshots and songs no longer in the lists
  const keep = new Set(songs.map(s => s.uri));
  for (const [uri, h] of Object.entries(history)) {
    h.s = h.s.filter(x => now - x[0] <= KEEP_DAYS * DAY);
    if (!keep.has(uri) || !h.s.length) delete history[uri];
  }
  console.log(`Last.fm snapshot: ${found} songs found, ${missing} not on Last.fm, ${failed} failed (${lf.calls} requests)`);
  return { found, missing, failed };
}

// Plays per week now vs before for one song, or null if there isn't enough history yet
function momentum(snaps) {
  const s = [...snaps].sort((a, b) => a[0] - b[0]);
  if (s.length < 3) return null;
  const L = s[s.length - 1];
  // "now" starts at the oldest snapshot in the recent window that still has an earlier one before it
  let r = -1;
  for (let k = s.length - 2; k >= 1; k--) {
    if (L[0] - s[k][0] > RECENT_DAYS * DAY) break;
    if (s[k][0] - s[0][0] >= 1.5 * DAY) r = k;
  }
  if (r < 0) return null;
  const R = s[r];
  const B = s.find(x => R[0] - x[0] <= BASELINE_DAYS * DAY && R[0] - x[0] >= 1.5 * DAY);
  if (!B) return null;
  const perWeek = (a, b) => Math.max(0, b[1] - a[1]) / ((b[0] - a[0]) / DAY) * 7;
  const now = perWeek(R, L), before = perWeek(B, R);
  return {
    now, before,
    score: Math.log((now + CUSHION) / (before + CUSHION)),
    change: before > 0 ? now / before - 1 : null,
    nowDays: (L[0] - R[0]) / DAY, beforeDays: (R[0] - B[0]) / DAY
  };
}

function fmtPct(c) { return c === null ? 'new' : `${c >= 0 ? '+' : ''}${Math.round(c * 100)}%`; }


// ---- Stand-in: your songs that are in Last.fm's charts right now ----
const CHARTS = [
  { label: 'Global', weight: 1.0, method: 'chart.getTopTracks', params: {} },
  { label: 'UK', weight: 0.9, method: 'geo.getTopTracks', params: { country: 'United Kingdom' } },
  { label: 'US', weight: 0.9, method: 'geo.getTopTracks', params: { country: 'United States' } },
  { label: 'Austria', weight: 0.8, method: 'geo.getTopTracks', params: { country: 'Austria' } }
];
const norm = s => String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const chartKey = (title, artist) => norm(cleanTitle(title)) + ' | ' + norm(artist);

async function standin(lf, songs) {
  const best = new Map();                       // key → { score, where }
  for (const c of CHARTS) {
    let rank = 0;
    for (let page = 1; page <= 5; page++) {
      const d = await lf.call(c.method, { ...c.params, limit: '200', page: String(page) });
      const list = (d && ((d.tracks && d.tracks.track) || (d.toptracks && d.toptracks.track))) || [];
      if (!list.length) break;
      for (const t of list) {
        rank++;
        const k = chartKey(t.name, t.artist && (t.artist.name || t.artist['#text']));
        const score = c.weight * (1 - (rank - 1) / 1000);
        const cur = best.get(k);
        if (!cur || score > cur.score) best.set(k, { score, where: `${c.label} #${rank}` });
      }
    }
    console.log(`${c.label} chart: ${rank} tracks`);
  }
  const hits = [];
  for (const s of songs) {
    const b = best.get(chartKey(s.song, s.artist));
    if (b) hits.push({ ...s, ...b });
  }
  hits.sort((a, b) => b.score - a.score);
  const seen = new Set(hits.map(h => h.uri));
  const order = [...hits, ...songs.filter(s => !seen.has(s.uri))];
  if (PLAYLIST) await replacePlaylist(await createClient(), PLAYLIST, order.map(s => s.uri));
  const lines = [`# Having a Moment (stand-in) — ${new Date().toISOString().slice(0, 10)}`, '',
    'Your songs currently in Last.fm\'s top 1,000 (Global, UK, US, Austria), best placing first. Everything else follows in Bangers order. Replaced by the real breakout ranking once there is enough history.', '',
    '| # | Song | Artist | Best chart placing |', '|---|---|---|---|'];
  hits.forEach((h, i) => lines.push(`| ${i + 1} | ${h.song} | ${h.artist} | ${h.where} |`));
  fs.writeFileSync(REPORT_FILE, lines.join('\n') + '\n');
  console.log(`Stand-in: ${hits.length} of your songs are in the charts; ${order.length} songs in the playlist`);
}

async function main() {
  if (!process.env.LASTFM_API_KEY) throw new Error('LASTFM_API_KEY secret is not set');
  if (!fs.existsSync(RANKING_FILE)) throw new Error('bangers-ranking.csv not found — run weekly.js first');

  const songs = parseCsv(fs.readFileSync(RANKING_FILE, 'utf8'))
    .filter(r => r.track_uri && r.song)
    .map(r => ({ uri: r.track_uri, song: r.song, artist: (r.artists || '').split(';')[0].trim() }));
  let history = {};
  try { history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch (e) { /* first run */ }

  const lf = new LastFm(process.env.LASTFM_API_KEY, path.join(DATA_DIR, 'lastfm-cache.json'));
  if (MODE === 'standin') return standin(lf, songs);
  const stats = await snapshot(lf, songs, history);
  if (lf.blocked['track.getInfo']) throw new Error(`Can't read play counts, so nothing was saved: ${lf.blocked['track.getInfo']}`);
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(history));
  if (MODE === 'snapshot') return;

  const scored = [];
  for (const s of songs) {
    const h = history[s.uri];
    const m = h && momentum(h.s);
    if (m) scored.push({ ...s, ...m });
  }
  const lines = [`# Having a Moment — ${new Date().toISOString().slice(0, 10)}`, ''];
  if (!scored.length) {
    lines.push(`Not enough history yet (${stats.found} songs snapshotted). The playlist is built once there are three snapshots at least a day and a half apart.`);
    fs.writeFileSync(REPORT_FILE, lines.join('\n') + '\n');
    console.log('Not enough snapshot history yet; playlist left as it is.');
    return;
  }

  scored.sort((a, b) => b.score - a.score);
  const ranked = new Set(scored.map(s => s.uri));
  const picks = [...scored, ...songs.filter(s => !ranked.has(s.uri))];

  if (PLAYLIST && picks.length) {
    const api = await createClient();
    await replacePlaylist(api, PLAYLIST, picks.map(s => s.uri));
  }

  const d = scored[0];
  lines.push(`Comparing plays per week over the last ${d.nowDays.toFixed(1)} days with the ${d.beforeDays.toFixed(1)} days before (Last.fm, all listeners). Cushion: ${CUSHION} plays/week.`, '',
    '| # | Song | Artist | Plays/week now | Before | Change |', '|---|---|---|---|---|---|');
  scored.forEach((s, i) => lines.push(`| ${i + 1} | ${s.song} | ${s.artist} | ${Math.round(s.now).toLocaleString('en')} | ${Math.round(s.before).toLocaleString('en')} | ${fmtPct(s.change)} |`));
  fs.writeFileSync(REPORT_FILE, lines.join('\n') + '\n');
  console.log(`Having a Moment: ${picks.length} songs in the playlist, ${scored.length} ranked by momentum`);
}

main().catch(e => { console.error(e); process.exit(1); });
