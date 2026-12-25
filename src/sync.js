#!/usr/bin/env node
// Scarica i cataloghi streaming italiani da TMDB (dati JustWatch) e i voti IMDb / Rotten Tomatoes da OMDb.
// Produce public/data.json, letto dal frontend. Mantiene in data/ratings.json una cache dei voti
// per restare nel limite giornaliero di OMDb.
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from './config.js';
import { CATS, catsFor } from './categories.js';

// Ordine di preferenza; i nomi vengono confrontati senza spazi, maiuscole e simboli ("Now TV" = "NOW")
const PREFERRED = ['netflix', 'amazonprimevideo', 'disneyplus', 'hbomax', 'appletv', 'appletvplus', 'now', 'nowtv',
  'raiplay', 'paramountplus', 'mediasetinfinity', 'skygo', 'timvision', 'discoveryplus', 'discovery'];
const norm = (n) => n.toLowerCase().replace(/\+/g, 'plus').replace(/[^a-z0-9]/g, '');
const prefIndex = (p) => { const i = PREFERRED.indexOf(norm(p.name)); return i < 0 ? Infinity : i; };
const EXCLUDE = /channel|with ads|standard|kids|amazon video|google play|apple tv store|rakuten|chili|microsoft|youtube|justwatch|pluto|plex/i;
const DAY = 864e5;
const SHARDS = 64;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJSON(url, opts = {}, tries = 4) {
  for (let i = 1; ; i++) {
    let res;
    try { res = await fetch(url, opts); } catch (err) { if (i >= tries) throw err; await sleep(500 * 2 ** i); continue; }
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && i < tries) {
      const wait = (+res.headers.get('retry-after') || 2 ** i) * 1000;
      await sleep(wait); continue;
    }
    const body = await res.text().catch(() => '');
    const err = new Error(`HTTP ${res.status} su ${url.toString().split('?')[0]}: ${body.slice(0, 160)}`);
    err.status = res.status; throw err;
  }
}

function tmdb(p, params = {}) {
  const u = new URL(config.tmdbBase.replace(/\/$/, '') + p);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, v);
  const headers = { accept: 'application/json' };
  if (config.tmdbToken.length > 40) headers.authorization = 'Bearer ' + config.tmdbToken;
  else u.searchParams.set('api_key', config.tmdbToken);
  return fetchJSON(u, { headers });
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

async function readJSON(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}
async function writeJSONAtomic(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  await writeFile(tmp, JSON.stringify(data));
  await rename(tmp, file);
}

// ---------- piattaforme ----------
async function getProviders() {
  const q = { watch_region: config.region, language: config.language };
  const [m, t] = await Promise.all([tmdb('/watch/providers/movie', q), tmdb('/watch/providers/tv', q)]);
  const map = new Map();
  for (const p of [...m.results, ...t.results]) {
    const prio = p.display_priorities?.[config.region] ?? p.display_priority ?? 999;
    const cur = map.get(p.provider_id);
    if (!cur || prio < cur.prio) map.set(p.provider_id, { id: p.provider_id, name: p.provider_name, logo: p.logo_path, prio });
  }
  const all = [...map.values()].sort((a, b) => a.prio - b.prio);
  if (config.providers.length) {
    return config.providers.map((id) => map.get(id)).filter(Boolean);
  }
  const clean = all.filter((p) => !EXCLUDE.test(p.name));
  const pref = clean.filter((p) => prefIndex(p) < Infinity).sort((a, b) => prefIndex(a) - prefIndex(b));
  const rest = clean.filter((p) => prefIndex(p) === Infinity);
  const chosen = [...pref, ...rest].slice(0, config.providerLimit);
  const ids = new Set(chosen.map((p) => p.id));
  getProviders.excluded = all.filter((p) => !ids.has(p.id)).map(({ id, name }) => ({ id, name }));
  log(`Piattaforme italiane non incluse (${getProviders.excluded.length}): ` +
    getProviders.excluded.map((p) => `${p.name} (${p.id})`).join(', '));
  return chosen;
}

// ---------- catalogo ----------
// Scarica l'intero catalogo di ogni piattaforma (TMDB restituisce al massimo 500 pagine da 20 titoli).
async function getCatalog(providers) {
  const items = new Map();
  let failed = 0;

  const add = (p, type, d, page, offset, asc, total) => {
    d.results.forEach((r, i) => {
      const key = `${type}:${r.id}`;
      let it = items.get(key);
      if (!it) {
        it = { key, type, id: r.id, title: r.title || r.name, orig: r.original_title || r.original_name,
          date: r.release_date || r.first_air_date || '', poster: r.poster_path || null,
          overview: (r.overview || '').slice(0, 600), cats: catsFor(type, r.genre_ids),
          providers: new Set(), popularity: r.popularity || 0, rank: Infinity };
        items.set(key, it);
      }
      it.providers.add(p.id);
      const pos = (page - 1) * 20 + i;
      // il rank (ordine "Più visti") vale solo per la lista completa; i blocchi per anno non lo toccano
      if (offset === 0) it.rank = Math.min(it.rank, asc ? Math.max(0, total - 1 - pos) : pos);
      it.popularity = Math.max(it.popularity, r.popularity || 0);
    });
  };
  const fetchPage = async (p, type, page, extra = {}) => {
    const params = { watch_region: config.region, with_watch_providers: p.id,
      with_watch_monetization_types: 'flatrate|free|ads', language: config.language,
      include_adult: 'false', sort_by: 'popularity.desc', page, ...extra };
    try { return await tmdb('/discover/' + type, params); }
    catch (err) { if (err.status === 401) throw err; failed++; return null; }
  };
  const fetchAll = async (p, type, extra, first, offset = 0) => {
    const pages = Math.min(first.total_pages || 0, config.maxPages, 500);
    const asc = extra.sort_by === 'popularity.asc';
    add(p, type, first, 1, offset, asc, first.total_results);
    const list = []; for (let page = 2; page <= pages; page++) list.push(page);
    await pool(list, 10, async (page) => { const d = await fetchPage(p, type, page, extra); if (d) add(p, type, d, page, offset, asc, first.total_results); });
  };

  // TMDB non va oltre la pagina 500 (10.000 titoli). Un catalogo più grande viene diviso per anno di uscita
  // in blocchi sotto i 10.000, dimezzando l'intervallo finché serve, scaricati in ordine alfabetico; i titoli senza data vengono presi
  // dalla stessa lista in ordine inverso.
  const dateKey = (type) => (type === 'movie' ? 'primary_release_date' : 'first_air_date');
  const fetchByYears = async (p, type, y1, y2) => {
    const k = dateKey(type);
    // ordine alfabetico: stabile tra una pagina e l'altra, a differenza della popolarità (molti titoli a pari merito)
    const extra = { [`${k}.gte`]: y1 ? `${y1}-01-01` : undefined, [`${k}.lte`]: `${y2}-12-31`,
      sort_by: type === 'movie' ? 'original_title.asc' : 'original_name.asc' };
    const first = await fetchPage(p, type, 1, extra);
    if (!first) return;
    if (first.total_results > 10000 && (y1 ? y2 > y1 : true)) {
      const lo = y1 || 1900, mid = Math.floor((lo + y2) / 2);
      await fetchByYears(p, type, y1, mid);
      await fetchByYears(p, type, mid + 1, y2);
      return;
    }
    await fetchAll(p, type, extra, first, 1);
  };

  const jobs = [];
  for (const p of providers) for (const type of ['movie', 'tv']) jobs.push({ p, type });
  const thisYear = new Date().getFullYear() + 1;
  await pool(jobs, 3, async ({ p, type }) => {
    const first = await fetchPage(p, type, 1);
    if (!first) return;
    const total = first.total_results || 0, label = `${p.name} · ${type === 'movie' ? 'film' : 'serie'}`;
    await fetchAll(p, type, {}, first);
    if (total > 10000 && config.maxPages >= 500) {
      await fetchByYears(p, type, null, thisYear);
      const ascFirst = await fetchPage(p, type, 1, { sort_by: 'popularity.asc' });
      if (ascFirst) await fetchAll(p, type, { sort_by: 'popularity.asc' },
        { ...ascFirst, total_pages: Math.min(ascFirst.total_pages, Math.ceil((total - 10000) / 20) + 10) });
      const got = [...items.values()].filter((it) => it.type === type && it.providers.has(p.id)).length;
      log(`  ${label}: ${total} titoli, oltre il limite di TMDB: scaricati ${got} dividendo per anno`);
    } else log(`  ${label}: ${total} titoli`);
  });

  if (failed) log(`Attenzione: ${failed} pagine di catalogo non scaricate, i titoli relativi mancano in questo giro`);
  return items;
}

// ---------- voti ----------
async function enrichRatings(items, cache) {
  const now = Date.now();
  const todayStr = new Date().toISOString().slice(0, 10);
  if (cache._usage?.date !== todayStr) cache._usage = { date: todayStr, omdb: 0 };
  const ttl = config.ratingTtlDays * DAY;

  // Ordine: prima i più popolari, così il budget OMDb va ai titoli che contano di più.
  const ordered = [...items.values()].sort((a, b) => a.rank - b.rank || b.popularity - a.popularity);

  // 1) ID IMDb via TMDB (nessun limite pratico, cache permanente)
  const needExt = ordered.filter((it) => {
    const c = cache[it.key];
    return !c || (c.imdbId === null && now - (c.extAt || 0) > ttl);
  });
  log(`ID IMDb da cercare: ${needExt.length}`);
  await pool(needExt, 12, async (it) => {
    try {
      const ext = await tmdb(`/${it.type}/${it.id}/external_ids`);
      cache[it.key] = { ...(cache[it.key] || {}), imdbId: ext.imdb_id || null, extAt: now };
    } catch { /* riprova al prossimo giro */ }
  });

  // 2) Voti via OMDb, entro il budget giornaliero.
  // Prima i titoli mai votati, poi gli aggiornamenti. Un voto si aggiorna tanto più spesso quanto più il titolo è recente,
  // perché i voti dei titoli vecchi cambiano poco: così il budget non finisce tutto in aggiornamenti.
  if (!config.omdbKey) { log('OMDB_KEY assente: salto i voti IMDb e Rotten Tomatoes'); return { fetched: 0, pending: 0 }; }
  const refreshEvery = (it) => {
    const age = it.date ? (now - Date.parse(it.date)) / DAY : 0;
    if (!(age > 365)) return config.ratingTtlRecent * DAY;    // uscito nell'ultimo anno (o data sconosciuta)
    if (age <= 3 * 365) return config.ratingTtlMid * DAY;     // da 1 a 3 anni
    return config.ratingTtlOld * DAY;                         // più vecchio
  };
  const withId = ordered.filter((it) => cache[it.key]?.imdbId);
  const missing = withId.filter((it) => !cache[it.key].ratedAt);
  const stale = withId.filter((it) => cache[it.key].ratedAt && now - cache[it.key].ratedAt > refreshEvery(it))
    .sort((a, b) => cache[a.key].ratedAt - cache[b.key].ratedAt);
  const budget = Math.max(0, config.omdbDailyBudget - cache._usage.omdb);
  const batch = [...missing, ...stale].slice(0, budget);
  log(`Voti mancanti: ${missing.length}, da aggiornare: ${stale.length}, budget OMDb oggi: ${budget}`);

  let stop = null, fetched = 0;
  await pool(batch, 4, async (it) => {
    if (stop) return;
    const c = cache[it.key];
    const u = new URL(config.omdbBase);
    u.searchParams.set('i', c.imdbId); u.searchParams.set('apikey', config.omdbKey);
    let d;
    try { d = await fetchJSON(u); } catch (err) {
      // OMDb risponde 401 sia per chiave errata sia per limite raggiunto
      if (err.status === 401) stop = /limit/i.test(err.message) ? 'Limite giornaliero OMDb raggiunto' : 'La chiave OMDb non è valida o non è attiva';
      return;
    }
    cache._usage.omdb++;
    if (d.Response === 'False') {
      if (/limit/i.test(d.Error)) { stop = 'Limite giornaliero OMDb raggiunto'; return; }
      if (/invalid api key/i.test(d.Error)) { stop = 'La chiave OMDb non è valida'; return; }
      Object.assign(c, { imdb: null, votes: null, rt: null, meta: null, ratedAt: now });
      fetched++; return;
    }
    const rt = (d.Ratings || []).find((x) => x.Source === 'Rotten Tomatoes');
    Object.assign(c, {
      imdb: parseFloat(d.imdbRating) || null,
      votes: d.imdbVotes && d.imdbVotes !== 'N/A' ? +d.imdbVotes.replace(/,/g, '') : null,
      rt: rt ? parseInt(rt.Value, 10) : null,
      meta: d.Metascore && d.Metascore !== 'N/A' ? +d.Metascore : null,
      ratedAt: now,
    });
    fetched++;
  });
  if (stop) {
    log('OMDb: ' + stop);
    if (process.env.GITHUB_ACTIONS) console.log(`::warning title=OMDb::${stop}`);
    // Niente altre chiamate oggi: evita di sprecare richieste se il server riparte
    if (/limite/i.test(stop)) cache._usage.omdb = Math.max(cache._usage.omdb, config.omdbDailyBudget);
  }
  const pending = missing.filter((it) => !cache[it.key].ratedAt).length;
  return { fetched, pending, stop };
}

// ---------- esecuzione ----------
export async function runSync() {
  if (!config.tmdbToken) throw new Error('Manca TMDB_TOKEN (API key v3 o token v4 di TMDB)');
  const t0 = Date.now();
  const ratingsFile = path.join(config.dataDir, 'ratings.json');
  const cache = await readJSON(ratingsFile, {});

  const providers = await getProviders();
  log('Piattaforme:', providers.map((p) => `${p.name} (${p.id})`).join(', '));
  const items = await getCatalog(providers);
  log(`Titoli unici: ${items.size}`);

  const r = await enrichRatings(items, cache);
  await writeJSONAtomic(ratingsFile, cache);

  const sorted = [...items.values()].sort((a, b) => a.rank - b.rank || b.popularity - a.popularity);
  const out = {
    generatedAt: new Date().toISOString(),
    region: config.region,
    ratings: { pending: r.pending, note: r.stop || null },
    providers: providers.map(({ id, name, logo }) => ({ id, name, logo })),
    excluded: (getProviders.excluded || []).map((p) => p.name),
    categories: CATS.map(({ id, name }) => ({ id, name })),
    // Chiavi brevi per contenere il peso del file; la trama è nei file trame/<n>.json
    items: sorted.map((it) => {
      const c = cache[it.key] || {};
      return {
        ty: it.type === 'movie' ? 'm' : 't', id: it.id, t: it.title, o: it.orig !== it.title ? it.orig : undefined,
        d: it.date || undefined, p: it.poster || undefined, c: it.cats, pr: [...it.providers],
        ii: c.imdbId || undefined, im: c.imdb ?? undefined, iv: c.votes ?? undefined,
        rt: c.rt ?? undefined, mc: c.meta ?? undefined,
        nr: c.ratedAt && c.imdb == null && c.rt == null ? 1 : undefined, // controllato, nessun voto disponibile
      };
    }),
  };
  // Trame divise in SHARDS file, scelti in base all'ID TMDB: il frontend scarica solo quello che serve
  const shards = Array.from({ length: SHARDS }, () => ({}));
  for (const it of sorted) if (it.overview) shards[it.id % SHARDS][it.key] = it.overview;
  await Promise.all(shards.map((sh, n) => writeJSONAtomic(path.join(config.publicDir, 'trame', `${n}.json`), sh)));

  const outFile = path.join(config.publicDir, 'data.json');
  await writeJSONAtomic(outFile, out);
  const withVotes = out.items.filter((x) => x.im != null).length;
  log(`Fatto in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${out.items.length} titoli, ${withVotes} con voto IMDb, ` +
      `${r.fetched} voti scaricati ora, ${r.pending} titoli ancora senza voto`);
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSync().catch((err) => {
    console.error('Sincronizzazione fallita:', err.message);
    // Su GitHub Actions l'errore compare anche nel riepilogo del run
    if (process.env.GITHUB_ACTIONS) console.log(`::error title=Sincronizzazione fallita::${err.message.replace(/\r?\n/g, ' ')}`);
    process.exit(1);
  });
}
