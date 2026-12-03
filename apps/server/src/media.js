import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import mime from "mime-types";
import { db, currentUserId, certificationLevel, currentProfile, isUnrestricted, assetVisibleSql, titleVisibleSql, levelAllowed, ratingKey, ratingLevel, generatedDir, reindexTitleSearch } from "@kiwi/database";
import { titleAllowed } from "./profiles.js";
import { join } from "node:path";
import { ConfigError, destinationFor, downloadBlocker } from "@kiwi/downloads";
import {
  LANGUAGES, MEDIA_DOWNLOADER_ID, MEDIA_SCHEME, SourceError, assetSummary, cacheSummary, clearHttpCache, continueWatching, defaultRules, describeLocalTracks, describePrepared,
  getDownloadSettings, getMedia, getPlayback, getProvider, getRules, getTitle, imageUrl, inMyList, libraryTitles, nextUp, openTitle, providerDefinitions,
  publicProvider, publicSeasons, publicTitle, resetRules, segmentsFor, saveDownloadSettings, savePlayback, saveProvider, saveRules, setAnime, setLibrary, startRemux, planStart, createHlsSessions, videoEncoder, startAtBeginning, ensureSeason, ensureAllSeasons, playbackPlan,
} from "@kiwi/media";

const userId = currentUserId;
const now = () => new Date().toISOString();
const parse = (value, fallback) => { try { return JSON.parse(value) ?? fallback; } catch { return fallback; } };

const handle = fn => async (req, reply) => {
  try { return await fn(req, reply); }
  catch (error) {
    if (error instanceof SourceError) return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    if (error.statusCode && error.name !== "FastifyError") return reply.code(error.statusCode).send({ error: error.message });
    throw error;
  }
};

// Resolves with the promise's value, or `fallback` after `ms`; the timer never outlives the promise.
const within = (promise, ms, fallback) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => resolve(fallback), ms);
  promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});

const KINDS = ["movies", "shows", "anime"];
const SORTS = { popular: "popularity.desc", rated: "vote_average.desc", new: null };

export function registerMedia(app, { resolveTopic }) {
  const media = () => getMedia();

  // --------------------------------------------------------------------------------------------
  // Catalog browsing (live from the provider, cached)

  const lookup = db.prepare("SELECT id, type, tmdb_id, logo_path FROM titles WHERE type=? AND tmdb_id=?");
  const card = summary => {
    const local = lookup.get(summary.type, summary.tmdbId);
    return {
      ref: local?.id || `tmdb:${summary.type}:${summary.tmdbId}`, titleId: local?.id || null, type: summary.type, tmdbId: summary.tmdbId, title: summary.title, year: summary.year,
      rating: summary.rating, overview: summary.overview, poster: imageUrl(summary.posterPath, "w342"), backdrop: imageUrl(summary.backdropPath, "w780"),
      logo: imageUrl(local?.logo_path, "w500"), isAnime: summary.isAnime, inLibrary: inMyList(local?.id),
    };
  };
  const cards = results => results.map(card);
  const only = (kind, results) => kind === "anime" ? results.filter(item => item.isAnime) : results.filter(item => !item.isAnime);

  // Restricted profiles only see catalog titles whose rating they may watch. Titles already known locally use
  // their stored rating; others are looked up (TMDB details are cached for hours).
  const allowedCard = async item => {
    if (item.titleId) return titleAllowed(item.titleId);
    const detail = await media().tmdb.details(item.type, item.tmdbId).catch(() => null);
    return levelAllowed(certificationLevel(detail?.certification));
  };
  const visible = async items => {
    if (isUnrestricted()) return items;
    const allowed = await Promise.all(items.map(allowedCard));
    return items.filter((item, index) => allowed[index]);
  };

  const tmdbReady = () => {
    if (!getProvider("tmdb").configured) throw new ConfigError("Add your TMDB key in Settings → Streaming to browse movies, shows, and anime.", 400);
  };

  app.get("/api/v1/catalog/home", handle(async req => {
    const kind = req.query.kind;
    if (!KINDS.includes(kind)) throw new ConfigError("kind must be movies, shows, or anime.");
    tmdbReady();
    const { tmdb } = media();
    const rails = {
      movies: [["trending", "Trending this week", () => tmdb.trending("movie")], ["popular", "Popular", () => tmdb.popular("movie")], ["rated", "Top rated", () => tmdb.topRated("movie")], ["playing", "In theaters", () => tmdb.nowPlaying()]],
      shows: [["trending", "Trending this week", () => tmdb.trending("show")], ["popular", "Popular", () => tmdb.popular("show")], ["rated", "Top rated", () => tmdb.topRated("show")], ["airing", "On the air", () => tmdb.airingToday()]],
      anime: [["trending", "Popular anime series", () => tmdb.discover("show", { anime: true })], ["rated", "Top rated series", () => tmdb.discover("show", { anime: true, sort: "vote_average.desc" })],
        ["movies", "Anime movies", () => tmdb.discover("movie", { anime: true })], ["recent", "New this year", () => tmdb.discover("show", { anime: true, sort: "first_air_date.desc", minVotes: 20, year: new Date().getFullYear() })]],
    }[kind];
    const settled = await Promise.allSettled(rails.map(([, , load]) => load()));
    if (settled.every(result => result.status === "rejected")) throw settled[0].reason;
    const built = await Promise.all(rails.map(async ([id, title], index) => settled[index].status === "fulfilled"
      ? { id, title, items: (await visible(cards(kind === "anime" ? settled[index].value.results : only(kind, settled[index].value.results)))).slice(0, 20) } : null));
    return { rails: built.filter(rail => rail?.items.length) };
  }));

  // A title's logo, for the Apple TV app to lay over the wide artwork of the card in focus. TMDB's lists carry no
  // logos, so cards have one only for titles already known here; the app asks for the rest one at a time, as their
  // cards open up. Read-only: unlike /titles/:ref, it never saves the title.
  const localTitle = db.prepare("SELECT id, type, tmdb_id, logo_path FROM titles WHERE id=?");
  app.get("/api/v1/catalog/logo", handle(async req => {
    const ref = String(req.query.ref || "");
    const match = /^tmdb:(movie|show):(\d+)$/.exec(ref);
    const local = match ? lookup.get(match[1], Number(match[2])) : localTitle.get(ref);
    if (local && !titleAllowed(local.id) || !local && !match) throw new ConfigError("Title not found.", 404);
    if (local && (local.logo_path || !local.tmdb_id)) return { logo: imageUrl(local.logo_path, "w500") };
    tmdbReady();
    const detail = await media().tmdb.details(local?.type ?? match[1], local?.tmdb_id ?? Number(match[2]));
    if (!local && !levelAllowed(certificationLevel(detail.certification))) throw new ConfigError("Title not found.", 404);
    return { logo: imageUrl(detail.logoPath, "w500") };
  }));

  app.get("/api/v1/catalog/genres", handle(async req => {
    const kind = req.query.kind;
    if (!KINDS.includes(kind)) throw new ConfigError("kind must be movies, shows, or anime.");
    tmdbReady();
    const type = kind === "movies" || req.query.type === "movie" ? "movie" : "show";
    return (await media().tmdb.genres(type)).filter(genre => !(kind === "anime" && genre.id === 16));
  }));

  app.get("/api/v1/catalog/browse", handle(async req => {
    const { kind, genre, sort = "popular", page = 1 } = req.query;
    if (!KINDS.includes(kind) || !SORTS.hasOwnProperty(sort)) throw new ConfigError("Invalid browse request.");
    tmdbReady();
    const type = kind === "movies" || (kind === "anime" && req.query.type === "movie") ? "movie" : "show";
    const sortKey = SORTS[sort] ?? (type === "movie" ? "primary_release_date.desc" : "first_air_date.desc");
    const result = await media().tmdb.discover(type, { genre: genre ? Number(genre) : undefined, anime: kind === "anime", sort: sortKey, page: Number(page) || 1, minVotes: sort === "new" ? 10 : undefined });
    return { page: result.page, totalPages: result.totalPages, items: await visible(cards(kind === "anime" ? result.results : only(kind, result.results))) };
  }));

  app.get("/api/v1/catalog/search", handle(async req => {
    const q = String(req.query.q || "").trim();
    if (!q) return { items: [] };
    tmdbReady();
    const type = req.query.type === "movie" ? "movie" : req.query.type === "show" ? "show" : undefined;
    const result = await media().tmdb.search(q, { type, page: Number(req.query.page) || 1 });
    const items = await visible(cards(result.results));
    const kind = req.query.kind;
    return { page: result.page, totalPages: result.totalPages, items: kind === "anime" ? items.filter(item => item.isAnime) : kind === "movies" || kind === "shows" ? items.filter(item => !item.isAnime && item.type === (kind === "movies" ? "movie" : "show")) : items };
  }));

  // --------------------------------------------------------------------------------------------
  // Recommendations: what TMDB suggests to people who liked what this profile watched.

  // Titles watched far enough to say something about taste (finished, ten minutes, or half), most recent first.
  const watchedTitles = () => db.prepare(`SELECT t.*, max(cs.last_viewed_at) last_viewed FROM consumption_state cs
    JOIN assets a ON a.id=cs.asset_id JOIN titles t ON t.id=a.title_id
    WHERE cs.user_id=? AND t.tmdb_id IS NOT NULL AND (cs.completed=1 OR cs.progress_ms>=600000 OR cs.progress_ms>=a.duration_ms*0.5) AND ${titleVisibleSql("t")}
    GROUP BY t.id ORDER BY last_viewed DESC`).all(userId());
  // Anything the profile has started is not suggested to it again.
  const startedTitles = () => new Set(db.prepare("SELECT DISTINCT a.title_id FROM consumption_state cs JOIN assets a ON a.id=cs.asset_id WHERE cs.user_id=? AND a.title_id IS NOT NULL").all(userId()).map(row => row.title_id));
  const fitsKind = (kind, type) => item => kind === "home" ? true
    : kind === "anime" ? item.isAnime && (!type || item.type === type)
    : !item.isAnime && item.type === (kind === "movies" ? "movie" : "show");

  // Rows for Home and the Movies, TV Shows, and Anime pages: "Top picks for you" (suggested by several things you
  // watched, recent ones counting more), then "Because you watched …" for the two most recent. With no history
  // yet, picks come from the Watch List instead. Empty when nothing fits or TMDB isn't set up.
  app.get("/api/v1/catalog/for-you", handle(async req => {
    const kind = req.query.kind || "home";
    if (kind !== "home" && !KINDS.includes(kind)) throw new ConfigError("kind must be home, movies, shows, or anime.");
    if (!getProvider("tmdb").configured) return { rails: [] };
    const type = ["movie", "show"].includes(req.query.type) ? req.query.type : null;
    const fits = fitsKind(kind, type);
    const asItem = title => ({ isAnime: Boolean(title.is_anime), type: title.type });
    let seeds = watchedTitles().filter(title => fits(asItem(title))).slice(0, 8);
    const fromList = !seeds.length;
    if (fromList) seeds = libraryTitles({ limit: 40 }).filter(title => title.tmdb_id && fits(asItem(title))).slice(0, 6);
    if (!seeds.length) return { rails: [] };
    const started = startedTitles(), seedIds = new Set(seeds.map(seed => seed.id));
    const settled = await Promise.allSettled(seeds.map(seed => media().tmdb.recommendations(seed.type, seed.tmdb_id)));
    const perSeed = seeds.map((seed, index) => ({
      seed, items: settled[index].status === "fulfilled" ? cards(settled[index].value.results).filter(item => fits(item) && !started.has(item.titleId) && !seedIds.has(item.titleId)) : [],
    }));
    const scores = new Map();
    perSeed.forEach(({ items }, seedIndex) => items.forEach((item, rank) => {
      const entry = scores.get(item.ref) || { item, score: 0 };
      entry.score += 1 / (1 + seedIndex * 0.35) / Math.sqrt(rank + 1);
      scores.set(item.ref, entry);
    }));
    const picks = await visible([...scores.values()].sort((a, b) => b.score - a.score).map(entry => entry.item).slice(0, 24));
    const rails = [];
    if (picks.length >= 4) rails.push({ id: "picks", title: "Top picks for you", items: picks.slice(0, 20) });
    if (!fromList) {
      // Each "Because you watched" row leaves out what is already near the front of the rows above it.
      const shown = new Set(picks.slice(0, 10).map(item => item.ref));
      for (const { seed, items } of perSeed.slice(0, 2)) {
        const own = (await visible(items.filter(item => !shown.has(item.ref)).slice(0, 24))).slice(0, 20);
        if (own.length < 4) continue;
        rails.push({ id: `because-${seed.id}`, title: `Because you watched ${seed.title}`, items: own });
        own.slice(0, 10).forEach(item => shown.add(item.ref));
      }
    }
    return { rails };
  }));

  // "More like this" on a title's page.
  app.get("/api/v1/titles/:id/similar", handle(async (req, reply) => {
    const title = db.prepare("SELECT * FROM titles WHERE id=?").get(req.params.id);
    if (!title) return reply.code(404).send({ error: "Not found" });
    if (!title.tmdb_id || !getProvider("tmdb").configured) return { items: [] };
    const found = await media().tmdb.recommendations(title.type, title.tmdb_id);
    const items = cards(found.results).filter(item => item.titleId !== title.id && !(item.tmdbId === title.tmdb_id && item.type === title.type));
    return { items: (await visible(items.slice(0, 24))).slice(0, 20) };
  }));

  // The banner at the top of Home and the Movies, TV Shows, and Anime pages: what you are in the middle of first
  // (Home only), then what is trending, each with its wide artwork, title logo, and genres.
  const bannerGenres = (genres, isAnime) => genres.filter(genre => !(isAnime && genre === "Animation")).slice(0, 3);
  const featureLocal = (title, next) => ({
    ref: title.id, titleId: title.id, type: title.type, title: title.title, year: title.year, overview: title.overview, rating: title.rating,
    backdrop: title.backdrop, logo: title.logo, genres: bannerGenres(title.genres, title.isAnime), isAnime: title.isAnime, inLibrary: title.inLibrary,
    runtimeMin: title.runtimeMin, certification: title.certification, play: next ? { id: next.asset.id, resume: next.resume, season: next.asset.season, episode: next.asset.episode } : null,
  });
  app.get("/api/v1/catalog/featured", handle(async req => {
    const kind = req.query.kind || "home";
    if (kind !== "home" && !KINDS.includes(kind)) throw new ConfigError("kind must be home, movies, shows, or anime.");
    const items = [];
    if (kind === "home") {
      for (const entry of continueWatching({ limit: 3 })) {
        if (entry.title.backdrop) items.push(featureLocal(entry.title, { asset: entry.asset, resume: entry.resume }));
      }
    }
    if (getProvider("tmdb").configured) {
      const { tmdb } = media();
      const lists = await Promise.allSettled(kind === "home" ? [tmdb.trending("movie"), tmdb.trending("show"), tmdb.discover("show", { anime: true })]
        : kind === "movies" ? [tmdb.trending("movie")] : kind === "shows" ? [tmdb.trending("show")] : [tmdb.discover("show", { anime: true }), tmdb.discover("movie", { anime: true })]);
      const pools = lists.map(result => result.status === "fulfilled" ? result.value.results.filter(item => item.backdropPath && (kind === "anime" || kind === "home" ? true : !item.isAnime)) : []);
      // Take from each list in turn so Home mixes movies, series, and anime.
      const picks = [];
      for (let index = 0; picks.length < 9 - items.length && pools.some(pool => pool[index]); index++) {
        for (const pool of pools) if (pool[index] && !picks.some(pick => pick.type === pool[index].type && pick.tmdbId === pool[index].tmdbId)) picks.push(pool[index]);
      }
      const chosen = picks.slice(0, 9 - items.length);
      const details = await Promise.allSettled(chosen.map(pick => tmdb.details(pick.type, pick.tmdbId)));
      for (const [index, result] of details.entries()) {
        if (result.status !== "fulfilled") continue;
        const detail = result.value;
        const local = lookup.get(detail.type, detail.tmdbId);
        if (local && items.some(item => item.titleId === local.id)) continue;
        if (local ? !titleAllowed(local.id) : !levelAllowed(certificationLevel(detail.certification))) continue;
        items.push({
          ref: local?.id || `tmdb:${detail.type}:${detail.tmdbId}`, titleId: local?.id || null, type: detail.type, title: detail.title, year: detail.year, overview: detail.overview,
          rating: detail.rating, backdrop: imageUrl(detail.backdropPath || chosen[index].backdropPath, "w1280"), logo: imageUrl(detail.logoPath, "w500"), genres: bannerGenres(detail.genres, detail.isAnime), isAnime: detail.isAnime,
          inLibrary: inMyList(local?.id), runtimeMin: detail.runtimeMin, certification: detail.certification, play: null,
        });
      }
    }
    return { items };
  }));

  // --------------------------------------------------------------------------------------------
  // Titles

  const resolveRef = async ref => {
    const match = /^tmdb:(movie|show):(\d+)$/.exec(ref);
    if (match) { tmdbReady(); return openTitle(match[1], Number(match[2]), media().tmdb); }
    const title = getTitle(ref);
    if (!title) return null;
    if (title.tmdb_id && getProvider("tmdb").configured) { try { return await openTitle(title.type, title.tmdb_id, media().tmdb); } catch { return title; } }
    return title;
  };

  const episodeRows = (titleId, season) => {
    const rows = db.prepare(`SELECT a.*, cs.progress_ms, cs.completed, cs.last_viewed_at FROM assets a LEFT JOIN consumption_state cs ON cs.asset_id=a.id AND cs.user_id=?
      WHERE a.title_id=? AND a.season_number=? AND ${assetVisibleSql("a")} ORDER BY a.episode_number`).all(userId(), titleId, season);
    const own = new Map();
    for (const row of db.prepare(`SELECT an.asset_id, t.id, t.slug, t.name, t.avatar_url FROM annotations an JOIN annotation_topics at ON at.annotation_id=an.id JOIN topics t ON t.id=at.topic_id
      JOIN assets a ON a.id=an.asset_id WHERE a.title_id=? AND a.season_number=? AND an.motivation!='clipping' ORDER BY t.name`).all(titleId, season)) {
      if (!own.has(row.asset_id)) own.set(row.asset_id, []);
      own.get(row.asset_id).push({ id: row.id, slug: row.slug, name: row.name, avatar_url: row.avatar_url });
    }
    return rows.map(row => ({
      ...assetSummary(row, row), downloaded: Boolean(row.file_path), topics: own.get(row.id) || [],
      like_count: db.prepare("SELECT coalesce(sum(count),0) count FROM asset_likes WHERE asset_id=?").get(row.id).count,
    }));
  };

  const presentTitle = title => {
    const next = nextUp(title.id);
    const downloaded = db.prepare("SELECT count(*) count FROM assets WHERE title_id=? AND file_path IS NOT NULL").get(title.id).count;
    const total = db.prepare("SELECT count(*) count FROM assets WHERE title_id=? AND (season_number IS NULL OR season_number>=1) AND availability!='unaired'").get(title.id).count;
    return {
      ...publicTitle(title), seasons: title.type === "show" ? publicSeasons(title.id) : [],
      nextUp: next ? { ...assetSummary(next.asset, next.progress), resume: next.resume, watched: next.watched, continuing: Boolean(next.continuing), downloaded: Boolean(next.asset.file_path) } : null,
      downloadedCount: downloaded, episodeCount: total,
    };
  };

  app.get("/api/v1/titles/:ref", handle(async (req, reply) => {
    const title = await resolveRef(decodeURIComponent(req.params.ref));
    if (!title || !titleAllowed(title.id)) return reply.code(404).send({ error: "Title not found" });
    // A series needs its first season's episodes to know what to play next.
    if (title.type === "show" && getProvider("tmdb").configured && !db.prepare("SELECT 1 FROM assets WHERE title_id=? AND season_number>=1").get(title.id)) {
      const first = db.prepare("SELECT number FROM title_seasons WHERE title_id=? AND number>=1 ORDER BY number LIMIT 1").get(title.id);
      if (first) await ensureSeason(title.id, first.number, media().tmdb).catch(() => {});
    }
    return presentTitle(title);
  }));

  app.get("/api/v1/titles/:id/episodes", handle(async (req, reply) => {
    const title = getTitle(req.params.id);
    if (!title || title.type !== "show") return reply.code(404).send({ error: "Show not found" });
    const season = Number(req.query.season ?? 1);
    if (!Number.isInteger(season) || season < 0) return reply.code(400).send({ error: "Invalid season" });
    if (getProvider("tmdb").configured) { try { await ensureSeason(title.id, season, media().tmdb); } catch (error) { if (!episodeRows(title.id, season).length) throw error; } }
    return { season, episodes: episodeRows(title.id, season) };
  }));

  app.put("/api/v1/titles/:id/library", handle(async (req, reply) => {
    if (typeof req.body?.inLibrary !== "boolean") return reply.code(400).send({ error: "inLibrary must be true or false" });
    if (!getTitle(req.params.id)) return reply.code(404).send({ error: "Title not found" });
    const title = await setLibrary(req.params.id, req.body.inLibrary, { tmdb: getProvider("tmdb").configured ? media().tmdb : null, images: media().images });
    return presentTitle(title);
  }));

  app.put("/api/v1/titles/:id/anime", handle(async (req, reply) => {
    if (typeof req.body?.isAnime !== "boolean") return reply.code(400).send({ error: "isAnime must be true or false" });
    const title = setAnime(req.params.id, req.body.isAnime);
    if (!title) return reply.code(404).send({ error: "Title not found" });
    return presentTitle(title);
  }));

  app.post("/api/v1/titles/:id/refresh", handle(async (req, reply) => {
    const title = getTitle(req.params.id);
    if (!title) return reply.code(404).send({ error: "Title not found" });
    tmdbReady();
    const fresh = await openTitle(title.type, title.tmdb_id, media().tmdb, { refresh: true });
    if (fresh.type === "show") await ensureAllSeasons(fresh.id, media().tmdb, { force: true });
    return presentTitle(getTitle(fresh.id));
  }));

  // Admin only (see profiles.js): replaces the title's certification; null goes back to it.
  app.put("/api/v1/titles/:id/rating", handle(async (req, reply) => {
    const level = ratingLevel(req.body?.rating);
    if (level === undefined) return reply.code(400).send({ error: "rating must be a rating level or null" });
    if (!db.prepare("UPDATE titles SET content_rating=?, updated_at=? WHERE id=?").run(level, now(), req.params.id).changes) return reply.code(404).send({ error: "Title not found" });
    return presentTitle(getTitle(req.params.id));
  }));

  // Tags on a whole movie or series also apply to all of its episodes.
  app.post("/api/v1/titles/:id/topics", handle(async (req, reply) => {
    const title = getTitle(req.params.id);
    if (!title) return reply.code(404).send({ error: "Title not found" });
    const timestamp = now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const { topic, code, error } = resolveTopic(req.body, timestamp, true);
      if (!topic) { db.exec("ROLLBACK"); return reply.code(code).send({ error }); }
      db.prepare("INSERT OR IGNORE INTO title_topics (title_id,topic_id,created_at) VALUES (?,?,?)").run(title.id, topic.id, timestamp);
      reindexTitleSearch(title.id);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return { topics: publicTitle(getTitle(title.id)).topics };
  }));
  app.delete("/api/v1/titles/:id/topics/:topicId", handle(async (req, reply) => {
    if (!getTitle(req.params.id)) return reply.code(404).send({ error: "Title not found" });
    db.prepare("DELETE FROM title_topics WHERE title_id=? AND topic_id=?").run(req.params.id, req.params.topicId);
    reindexTitleSearch(req.params.id);
    return { topics: publicTitle(getTitle(req.params.id)).topics };
  }));

  const libraryCard = row => {
    const next = nextUp(row.id);
    const counts = row.type === "show" ? db.prepare(`SELECT count(*) total, sum(CASE WHEN cs.completed=1 OR (cs.progress_ms>=a.duration_ms*0.92) THEN 1 ELSE 0 END) watched FROM assets a
      LEFT JOIN consumption_state cs ON cs.asset_id=a.id AND cs.user_id=? WHERE a.title_id=? AND a.season_number>=1 AND a.availability!='unaired'`).get(userId(), row.id) : null;
    return { ...publicTitle(row, { withTopics: false }), ref: row.id, watchedCount: counts?.watched || 0, episodeCount: counts?.total || 0, progressMs: next?.asset && next.resume ? next.progress?.progress_ms || 0 : 0, durationMs: next?.asset?.duration_ms || null, watched: Boolean(next?.watched && row.type === "movie") };
  };

  app.get("/api/v1/titles", handle(async req => {
    const { type, anime, sort, q, limit = 60, offset = 0 } = req.query;
    const rows = libraryTitles({ type: type === "movie" || type === "show" ? type : undefined, anime: anime === undefined ? undefined : anime === "1" || anime === "true", sort, q: q ? String(q) : undefined, limit: Math.min(Number(limit) || 60, 200), offset: Number(offset) || 0 });
    return rows.map(libraryCard);
  }));

  app.get("/api/v1/continue", handle(async req => {
    const { kind, limit = 20 } = req.query;
    const filter = kind === "anime" ? { anime: true } : kind === "movies" ? { type: "movie", anime: false } : kind === "shows" ? { type: "show", anime: false } : {};
    return continueWatching({ limit: Math.min(Number(limit) || 20, 50), ...filter });
  }));

  // --------------------------------------------------------------------------------------------
  // Playback: pick a source, report tracks, stream bytes

  const capsOf = body => Array.isArray(body?.caps) ? body.caps.filter(cap => typeof cap === "string").slice(0, 8) : [];

  app.post("/api/v1/assets/:id/stream", handle(async (req, reply) => {
    const id = req.params.id;
    if (!db.prepare("SELECT 1 FROM assets WHERE id=?").get(id)) return reply.code(404).send({ error: "Not found" });
    const { sources } = media();
    const work = sources.prepare(id, { sourceId: req.body?.sourceId, caps: capsOf(req.body), rediscover: Boolean(req.body?.rediscover) });
    work.catch(() => {});
    // Answer within a few seconds either way, so the player can show what is happening while it waits.
    const waited = await within(work.then(result => ({ result }), error => ({ error })), 4_000, { pending: true });
    if (waited.pending) return reply.code(202).send({ status: "preparing", stage: sources.stage(id) });
    if (waited.error?.code === "downloading") return reply.code(202).send({ status: "preparing", stage: waited.error.message });
    if (waited.error) throw waited.error;
    // A preparation may be shared with, or reused from, a warm-up for another browser: plan for this one.
    const prepared = waited.result.info ? { ...waited.result, plan: playbackPlan(waited.result.info, waited.result.chosen, { caps: capsOf(req.body) }) } : waited.result;
    const described = describePrepared(id, prepared);
    if (described.needsExternalSubtitles) lookOnline(id, described);
    return described;
  }));

  // A title page was opened: get what its Play button points to ready, so pressing it starts quickly. A movie or
  // episode played before, or a show you're in the middle of, is opened in full; anything else only has its
  // releases found (adding a torrent to TorBox for every title you look at would use up its hourly limit).
  app.post("/api/v1/assets/:id/warm", handle(async (req, reply) => {
    const asset = db.prepare("SELECT id, title_id, file_path FROM assets WHERE id=?").get(req.params.id);
    if (!asset) return reply.code(404).send({ error: "Not found" });
    if (!asset.title_id || (asset.file_path && existsSync(asset.file_path)) || !getProvider("torbox").configured) return reply.code(202).send({ status: "skipped" });
    const played = db.prepare("SELECT 1 FROM playback_sources WHERE asset_id=? AND status='selected'").get(asset.id)
      || db.prepare("SELECT 1 FROM consumption_state cs JOIN assets a ON a.id=cs.asset_id WHERE cs.user_id=? AND a.title_id=? AND cs.last_viewed_at IS NOT NULL LIMIT 1").get(userId(), asset.title_id);
    const { sources } = media();
    (played ? sources.prepare(asset.id) : sources.check(asset.id)).catch(error => console.log(`[media] warm-up for ${asset.id}: ${error.message}`));
    return reply.code(202).send({ status: played ? "opening" : "finding" });
  }));

  // When the file has no subtitles in your language, fetch them in the background; the player picks them up when ready.
  function lookOnline(assetId, described) {
    if (!getProvider("opensubtitles").configured) return;
    const asset = db.prepare("SELECT * FROM assets WHERE id=?").get(assetId);
    const title = asset.title_id ? getTitle(asset.title_id) : null;
    const audio = described.audio.find(track => track.position === described.chosen.audioPosition)?.language;
    const language = getPlayback().subtitleLanguages.find(code => code !== audio);
    if (!language) return;
    const query = title ? { imdbId: title.imdb_id, season: title.type === "show" ? asset.season_number : undefined, episode: asset.episode_number, query: title.title, year: title.year } : { query: asset.title };
    media().subtitles.findExternal(assetId, null, language, query).then(row => row && media().subtitles.ensure(row.id)).catch(() => {});
  }

  app.get("/api/v1/assets/:id/sources", handle(async (req, reply) => {
    if (!db.prepare("SELECT 1 FROM assets WHERE id=?").get(req.params.id)) return reply.code(404).send({ error: "Not found" });
    return { sources: media().sources.sources(req.params.id) };
  }));

  // Skippable parts (intro, recap, credits, preview) of what is playing. The player asks once playback has started.
  app.get("/api/v1/assets/:id/segments", handle(async (req, reply) => {
    if (!db.prepare("SELECT 1 FROM assets WHERE id=?").get(req.params.id)) return reply.code(404).send({ error: "Not found" });
    return { segments: await segmentsFor(req.params.id) };
  }));

  app.get("/api/v1/assets/:id/tracks", handle(async (req, reply) => {
    const result = await describeLocalTracks(req.params.id, { caps: String(req.query.caps || "").split(",").filter(Boolean) });
    if (!result) return reply.code(404).send({ error: "This video has no local file to read." });
    return result;
  }));

  const sourceInput = async assetId => {
    const asset = db.prepare("SELECT file_path FROM assets WHERE id=?").get(assetId);
    if (asset?.file_path && existsSync(asset.file_path)) return asset.file_path;
    return (await media().sources.input(assetId)).url;
  };

  const hls = createHlsSessions({ directory: join(generatedDir, "hls") });
  app.addHook("onClose", async () => hls.closeAll());
  app.get("/api/v1/hls/:session/:file", async (req, reply) => {
    const path = hls.file(req.params.session, req.params.file);
    if (!path) return reply.code(404).send({ error: "Stream not found" });
    const playlist = req.params.file.endsWith(".m3u8");
    reply.header("Content-Type", playlist ? "application/vnd.apple.mpegurl" : "video/mp4").header("Cache-Control", playlist ? "no-store" : "private, max-age=3600");
    return reply.send(playlist ? startAtBeginning(await readFile(path, "utf8")) : createReadStream(path));
  });

  // Where each repackaged stream really starts (see planStart). The player asks for it alongside the stream
  // itself, so both share one keyframe lookup.
  const starts = new Map();
  const startPlan = async (assetId, start, video) => {
    const input = await sourceInput(assetId);
    const key = [input, start, video].join("|");
    let entry = starts.get(key);
    if (!entry || entry.expires < Date.now()) {
      entry = { plan: planStart({ input, start, video }), expires: Date.now() + 30 * 60_000 };
      starts.set(key, entry);
      for (const [old, value] of starts) if (starts.size > 300 || value.expires < Date.now()) starts.delete(old); else break;
    }
    return { input, plan: await entry.plan };
  };
  const streamQuery = query => ({
    start: Math.max(0, Math.round((Number(query.start) || 0) * 1000) / 1000),
    video: query.video === "transcode" ? "transcode" : "copy",
  });

  // The moment of the movie that a repackaged stream's time 0 shows, so the player can keep its clock (and
  // subtitles, and the progress bar) on the movie rather than on the stream.
  app.get("/api/v1/assets/:id/stream-start", handle(async (req, reply) => {
    if (!db.prepare("SELECT 1 FROM assets WHERE id=?").get(req.params.id)) return reply.code(404).send({ error: "Not found" });
    const { start, video } = streamQuery(req.query);
    const { plan } = await startPlan(req.params.id, start, video);
    return { origin: Math.round(plan.origin * 1000) / 1000 };
  }));

  // Repackaged playback: chosen audio track and/or re-encoded video, starting at `start` seconds.
  async function remux(req, reply, assetId) {
    const { start, video } = streamQuery(req.query);
    const audio = Math.max(0, Math.min(Number(req.query.audio) || 0, 31));
    const { input, plan } = await startPlan(assetId, start, video);
    const encoder = video === "transcode" ? await videoEncoder() : undefined;
    const onFallback = reason => req.log.warn({ reason }, "GPU encoding failed; encoding on the CPU instead");
    if (req.query.hls === "1") {
      const codec = req.query.codec === "hevc" ? "hevc" : undefined;
      const session = await hls.start({ input, plan, audioPosition: audio, video, videoCodec: codec, encoder, onFallback, key: [assetId, start, audio, video, codec || ""].join("|") });
      return reply.header("Cache-Control", "no-store").redirect(`/api/v1/hls/${session.id}/index.m3u8`, 302);
    }
    const job = startRemux({ input, plan, audioPosition: audio, video, videoCodec: req.query.codec === "hevc" ? "hevc" : undefined, encoder, onFallback });
    reply.raw.on("close", () => job.stop());
    reply.header("Content-Type", "video/mp4").header("Cache-Control", "no-store").header("X-Accel-Buffering", "no");
    return reply.send(job.stream);
  }

  // Streams a TorBox file to the browser with range support, refreshing the link when it has expired.
  async function proxy(req, reply, assetId) {
    const controller = new AbortController();
    reply.raw.on("close", () => controller.abort());
    // The stream cache refreshes expired links and serves the file's start and end from disk.
    const { url, row } = await media().sources.input(assetId);
    const upstream = await fetch(url, { headers: req.headers.range ? { range: req.headers.range } : {}, signal: controller.signal });
    if (upstream.status >= 400 && upstream.status !== 416) { await upstream.body?.cancel().catch(() => {}); return reply.code(502).send({ error: "The stream is unavailable right now." }); }
    const type = row.file_name ? mime.lookup(row.file_name) : false;
    reply.code(upstream.status).header("Accept-Ranges", "bytes").header("Content-Type", type || upstream.headers.get("content-type") || "video/mp4").header("Cache-Control", "no-store");
    for (const name of ["content-length", "content-range"]) if (upstream.headers.get(name)) reply.header(name, upstream.headers.get(name));
    if (req.method === "HEAD") { await upstream.body?.cancel().catch(() => {}); return reply.send(); }
    return reply.send(Readable.fromWeb(upstream.body));
  }

  // --------------------------------------------------------------------------------------------
  // Subtitles

  app.get("/api/v1/subtitles/:file", handle(async (req, reply) => {
    const id = req.params.file.replace(/\.vtt$/, "");
    const work = media().subtitles.ensure(id);
    if (!work) return reply.code(404).send({ error: "Subtitle not found" });
    const waited = await within(work, 120_000, null);
    if (!waited) return reply.code(202).header("Retry-After", "5").send({ status: "working" });
    if (waited.status === "unsupported") return reply.code(415).send({ error: "This subtitle format is image-based and cannot be shown." });
    if (waited.status !== "ready" || !waited.file_path || !existsSync(waited.file_path)) return reply.code(404).send({ error: waited.error || "Subtitle is unavailable" });
    reply.header("Content-Type", "text/vtt; charset=utf-8").header("Cache-Control", "public, max-age=86400");
    return reply.send(createReadStream(waited.file_path));
  }));

  // Looks a language up online (used when the file has none in your language).
  app.post("/api/v1/assets/:id/subtitles/search", handle(async (req, reply) => {
    const asset = db.prepare("SELECT * FROM assets WHERE id=?").get(req.params.id);
    if (!asset) return reply.code(404).send({ error: "Not found" });
    const language = String(req.body?.language || getPlayback().subtitleLanguages[0]);
    if (!LANGUAGES.some(([code]) => code === language)) return reply.code(400).send({ error: "Unknown language" });
    if (!getProvider("opensubtitles").configured) return reply.code(400).send({ error: "Add your OpenSubtitles login in Settings → Streaming to search online." });
    const title = asset.title_id ? getTitle(asset.title_id) : null;
    const row = await media().subtitles.findExternal(asset.id, null, language, title
      ? { imdbId: title.imdb_id, season: title.type === "show" ? asset.season_number : undefined, episode: asset.episode_number, query: title.title, year: title.year }
      : { query: asset.title });
    if (!row) return reply.code(404).send({ error: "No subtitles were found for that language." });
    return { track: media().subtitles.rowTrack(row) };
  }));

  app.get("/api/v1/assets/:id/subtitles", handle(async req => {
    const selected = db.prepare("SELECT id FROM playback_sources WHERE asset_id=? AND status='selected'").get(req.params.id);
    const asset = db.prepare("SELECT file_path FROM assets WHERE id=?").get(req.params.id);
    return { subtitles: media().subtitles.tracks(req.params.id, asset?.file_path ? "local" : selected?.id) };
  }));

  // --------------------------------------------------------------------------------------------
  // Per-profile preferences that follow the profile across devices. Only known keys are stored.

  const PREFERENCE_KEYS = new Set(["tracks"]);
  const PREFERENCE_LIMIT = 64 * 1024;
  app.get("/api/v1/preferences/:key", handle(async (req, reply) => {
    if (!PREFERENCE_KEYS.has(req.params.key)) return reply.code(404).send({ error: "Unknown preference" });
    const row = db.prepare("SELECT value_json FROM profile_preferences WHERE user_id=? AND key=?").get(userId(), req.params.key);
    return { value: row ? parse(row.value_json, null) : null };
  }));
  app.put("/api/v1/preferences/:key", handle(async (req, reply) => {
    if (!PREFERENCE_KEYS.has(req.params.key)) return reply.code(404).send({ error: "Unknown preference" });
    const value = req.body?.value;
    if (!value || typeof value !== "object" || Array.isArray(value)) return reply.code(400).send({ error: "value must be an object" });
    const json = JSON.stringify(value);
    if (json.length > PREFERENCE_LIMIT) return reply.code(413).send({ error: "That preference is too large" });
    db.prepare(`INSERT INTO profile_preferences (user_id,key,value_json,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(user_id,key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`).run(userId(), req.params.key, json, now());
    return { ok: true };
  }));

  // --------------------------------------------------------------------------------------------
  // Images

  app.get("/api/v1/images/tmdb/:size/:file", async (req, reply) => {
    const found = await media().images.get(req.params.size, `/${req.params.file}`).catch(() => null);
    if (!found) return reply.code(404).send();
    const { mtimeMs, size } = statSync(found.path);
    const etag = `"${size}-${Math.round(mtimeMs)}"`;
    reply.header("Cache-Control", "public, max-age=31536000, immutable").header("ETag", etag).header("Content-Type", found.contentType || "image/jpeg");
    if (req.headers["if-none-match"] === etag) return reply.code(304).send();
    return reply.send(createReadStream(found.path));
  });

  // --------------------------------------------------------------------------------------------
  // Settings

  const settingsPayload = () => ({
    providers: Object.keys(providerDefinitions).map(publicProvider), rules: getRules(), defaultRules, playback: getPlayback(), downloads: getDownloadSettings(),
    languages: LANGUAGES.map(([code, name]) => ({ code, name })),
    roots: db.prepare("SELECT id,name,absolute_path,read_only FROM library_roots ORDER BY name").all(),
  });
  app.get("/api/v1/media/settings", handle(async () => settingsPayload()));

  app.put("/api/v1/media/providers/:id", handle(async req => saveProvider(req.params.id, req.body || {})));

  app.post("/api/v1/media/providers/:id/test", handle(async (req, reply) => {
    const id = req.params.id;
    if (!providerDefinitions[id]) return reply.code(404).send({ error: "Unknown provider" });
    const provider = getProvider(id);
    if (!provider.configured && provider.definition.fields.some(field => field.required)) return reply.code(400).send({ error: "Save the required settings first." });
    const { tmdb, torbox, opensubs } = media();
    try {
      if (id === "tmdb") { tmdb.client.resetBreaker(); await tmdb.verify(); return { ok: true, message: "Connected to TMDB." }; }
      if (id === "torbox") { torbox.client.resetBreaker(); const account = await torbox.account(); return { ok: true, message: `Connected to TorBox${account.plan !== undefined ? ` (plan ${account.plan})` : ""}.` }; }
      if (id === "torrentio") { const base = (provider.config.baseUrl || "https://torrentio.strem.fun").replace(/\/+$/, ""); const response = await fetch(`${base}/manifest.json`, { signal: AbortSignal.timeout(15_000) }); return response.ok ? { ok: true, message: "Torrentio is reachable." } : reply.code(502).send({ error: `Torrentio responded ${response.status}.` }); }
      if (id === "nyaa") { const base = (provider.config.baseUrl || "https://nyaa.si").replace(/\/+$/, ""); const response = await fetch(`${base}/?page=rss&q=test`, { signal: AbortSignal.timeout(15_000) }); return response.ok ? { ok: true, message: "Nyaa is reachable." } : reply.code(502).send({ error: `Nyaa responded ${response.status}.` }); }
      if (id === "theintrodb") { const found = await media().introDb.lookup({ tmdbId: 1396, type: "show", season: 1, episode: 1 }); return { ok: true, message: found.length ? "TheIntroDB is reachable." : "TheIntroDB answered, but had no times for the test episode." }; }
      if (id === "opensubtitles") { await opensubs.search({ imdbId: "tt0133093", language: "eng" }); return { ok: true, message: "OpenSubtitles accepted the key." }; }
    } catch (error) { return reply.code(error.statusCode === 401 ? 401 : 502).send({ error: error.message }); }
    return { ok: true };
  }));

  app.put("/api/v1/media/rules", handle(async req => saveRules(req.body || {})));
  app.post("/api/v1/media/rules/reset", handle(async () => resetRules()));
  app.put("/api/v1/media/playback", handle(async req => savePlayback(req.body || {})));
  app.put("/api/v1/media/downloads", handle(async req => saveDownloadSettings(req.body || {})));
  app.get("/api/v1/media/cache", handle(async () => {
    const clients = { tmdb: media().tmdb.client, torbox: media().torbox.client };
    const summary = cacheSummary();
    return { ...summary, providers: summary.providers.map(item => ({ ...item, stats: clients[item.provider]?.stats })) };
  }));
  app.delete("/api/v1/media/cache", handle(async () => { clearHttpCache(); return cacheSummary(); }));

  // --------------------------------------------------------------------------------------------
  // Downloads of movies and episodes into the chosen library folder

  function ensureDownloader() {
    if (!db.prepare("SELECT 1 FROM downloaders WHERE id=?").get(MEDIA_DOWNLOADER_ID)) {
      db.prepare("INSERT INTO downloaders (id,name,plugin,config_json,enabled,is_default,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(MEDIA_DOWNLOADER_ID, "Kiwi catalog", "kiwi-media", "{}", 1, 0, now(), now());
    }
  }

  function queueDownloads(assetIds) {
    const settings = getDownloadSettings();
    if (!settings.rootId) throw new ConfigError("Choose a download folder in Settings → Streaming first.");
    const unique = [...new Set(assetIds)];
    const queued = [], skipped = [];
    const plans = [];
    for (const id of unique) {
      const asset = db.prepare("SELECT a.*, t.type title_type, t.title show_title, t.is_anime FROM assets a JOIN titles t ON t.id=a.title_id WHERE a.id=?").get(id);
      if (!asset) { skipped.push({ id, reason: "not found" }); continue; }
      if (asset.file_path && existsSync(asset.file_path)) { skipped.push({ id, reason: "already saved" }); continue; }
      if (asset.availability === "unaired") { skipped.push({ id, reason: "not aired yet" }); continue; }
      if (db.prepare("SELECT 1 FROM downloads WHERE target_asset_id=? AND status IN ('queued','running','canceling')").get(id)) { skipped.push({ id, reason: "already queued" }); continue; }
      const folder = asset.is_anime ? settings.animeFolder : asset.title_type === "movie" ? settings.moviesFolder : settings.showsFolder;
      plans.push({ asset, folder });
    }
    if (!plans.length) return { queued, skipped };
    ensureDownloader();
    const first = destinationFor(settings.rootId, plans[0].folder);
    const blocked = downloadBlocker(first.root);
    if (blocked) throw new ConfigError(blocked);
    const start = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const insert = db.prepare(`INSERT INTO downloads (id,source,title,downloader_id,plugin,library_root_id,subfolder,vpn_mode,vpn_reason,status,message,topic_ids_json,target_asset_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      plans.forEach(({ asset, folder }, index) => {
        const id = randomUUID(), at = new Date(start + index).toISOString();
        const { subfolder } = destinationFor(settings.rootId, folder);
        const label = asset.title_type === "movie" ? asset.show_title : `${asset.show_title} S${String(asset.season_number).padStart(2, "0")}E${String(asset.episode_number).padStart(2, "0")}`;
        insert.run(id, `${MEDIA_SCHEME}${asset.id}`, label, MEDIA_DOWNLOADER_ID, "kiwi-media", settings.rootId, subfolder, "none", "Direct from TorBox", "queued", "Waiting to start", "[]", asset.id, at, at);
        queued.push({ id, assetId: asset.id });
      });
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return { queued, skipped };
  }

  app.post("/api/v1/assets/:id/download", handle(async (req, reply) => {
    if (!db.prepare("SELECT 1 FROM assets WHERE id=? AND title_id IS NOT NULL").get(req.params.id)) return reply.code(404).send({ error: "Only movies and episodes can be saved." });
    return reply.code(202).send(queueDownloads([req.params.id]));
  }));

  // Saves a whole season, the whole series, or a chosen set of episodes.
  app.post("/api/v1/titles/:id/download", handle(async (req, reply) => {
    const title = getTitle(req.params.id);
    if (!title) return reply.code(404).send({ error: "Title not found" });
    let ids;
    if (title.type === "movie") ids = db.prepare("SELECT id FROM assets WHERE title_id=?").all(title.id).map(row => row.id);
    else {
      if (getProvider("tmdb").configured) {
        if (Number.isInteger(req.body?.season)) await ensureSeason(title.id, req.body.season, media().tmdb);
        else await ensureAllSeasons(title.id, media().tmdb);
      }
      if (Array.isArray(req.body?.assetIds)) ids = req.body.assetIds.filter(id => typeof id === "string" && db.prepare("SELECT 1 FROM assets WHERE id=? AND title_id=?").get(id, title.id));
      else if (Number.isInteger(req.body?.season)) ids = db.prepare("SELECT id FROM assets WHERE title_id=? AND season_number=? ORDER BY episode_number").all(title.id, req.body.season).map(row => row.id);
      else ids = db.prepare("SELECT id FROM assets WHERE title_id=? AND season_number>=1 ORDER BY season_number, episode_number").all(title.id).map(row => row.id);
    }
    return reply.code(202).send(queueDownloads(ids));
  }));

  return { remux, proxy, libraryCard };
}
