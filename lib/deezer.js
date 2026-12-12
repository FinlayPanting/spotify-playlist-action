// Small Deezer API client. Deezer's public API needs no key; it allows about
// 50 requests per 5 seconds, so requests are spaced out and retried on hiccups.

const BASE = 'https://api.deezer.com';
const GAP_MS = 125;          // 8 requests/second across all workers, under Deezer's 10/second
const TIMEOUT_MS = 20000;    // give up on a single request after 20s

const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

class Deezer {
  constructor() {
    this.calls = 0;
    this.next = 0;           // earliest time the next request may start (shared by parallel workers)
  }

  async slot() {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + GAP_MS;
    if (at > now) await sleep(at - now);
  }

  // Parsed JSON, null if Deezer says it doesn't exist, undefined if the request failed
  async get(pathAndQuery) {
    const waits = [3000, 10000];
    for (let i = 0; ; i++) {
      await this.slot();
      this.calls++;
      try {
        const res = await fetch(BASE + pathAndQuery, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        const body = await res.json().catch(() => ({}));
        if (body.error) {
          if (body.error.code === 800) return null;                 // no data (not found)
          if (body.error.code === 4) { await sleep(5000); throw new Error('quota'); }   // going too fast
          throw new Error(`Deezer ${body.error.code} ${body.error.message || ''}`.trim());
        }
        if (!res.ok) throw new Error(`Deezer HTTP ${res.status}`);
        return body;
      } catch (e) {
        if (i >= waits.length) { console.log(`Deezer gave up on ${pathAndQuery.split('?')[0]}: ${e.message}`); return undefined; }
        await sleep(waits[i]);
      }
    }
  }

  // { id, rank } for a track, by Deezer id
  async track(id) {
    const d = await this.get(`/track/${id}`);
    if (d === undefined) return undefined;
    if (!d || !d.id) return null;
    return { id: d.id, rank: Number(d.rank) || 0 };
  }

  // { id, rank } by ISRC
  async byIsrc(isrc) {
    const d = await this.get(`/track/isrc:${encodeURIComponent(isrc)}`);
    if (d === undefined) return undefined;
    if (!d || !d.id) return null;
    return { id: d.id, rank: Number(d.rank) || 0 };
  }

  // Best { id, rank } match by artist and title (fallback when there's no ISRC match)
  async search(artist, title) {
    const q = `artist:"${artist.replace(/"/g, '')}" track:"${title.replace(/"/g, '')}"`;
    const d = await this.get(`/search?q=${encodeURIComponent(q)}&limit=10`);
    if (d === undefined) return undefined;
    const list = (d && d.data) || [];
    const a = norm(artist), t = norm(title);
    const hit = list.find(x => norm(x.artist && x.artist.name) === a && norm(x.title) === t)
      || list.find(x => norm(x.artist && x.artist.name) === a && norm(x.title_short) === t)
      || list.find(x => norm(x.artist && x.artist.name) === a);
    return hit ? { id: hit.id, rank: Number(hit.rank) || 0 } : null;
  }
}

module.exports = { Deezer };
