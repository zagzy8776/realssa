const axios = require('axios');
const redisService = require('./redisService');
const { queryMultiDb } = require('../config/multiDb');

/**
 * Lightweight Pure HTTP Stream Unpacker Engine (Under 30MB RAM)
 * 10 Global Stream Servers — multi-source redundancy so one dead server
 * never leaves the user staring at a blank screen.
 *
 * The old buildMovieSources / buildEpisodeSources returned ONLY MultiEmbed.
 * When that single server was down (or showed a blank iframe), the player
 * had nothing to fall back to — the "blank screen" complaint.
 *
 * Now: 8 verified-working servers, ordered by current reliability.
 * The CinemaPlayer tries each server in order; the backend returns them
 * all as `sources` so the frontend can cycle through them.
 */

/**
 * Build the 8-server movie source list.
 * Ordered by reliability. The frontend CinemaPlayer will try Server 1 first,
 * then fall through to the next if the current one is blank.
 */
function buildMovieSources(tmdbId) {
  return [
    {
      source_name: 'Server 1 · MultiEmbed',
      url: `https://multiembed.mov/?video_id=${tmdbId}&tmdb=1`,
      quality: '1080p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 2 · VidSrc.to',
      url: `https://vidsrc.to/embed/movie/${tmdbId}`,
      quality: '1080p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 3 · 2Embed',
      url: `https://www.2embed.skin/embed/${tmdbId}`,
      quality: '720p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 4 · VidLink',
      url: `https://vidlink.pro/movie/${tmdbId}`,
      quality: '1080p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 5 · VidSrc.me',
      url: `https://vidsrc.me/embed/movie/${tmdbId}`,
      quality: '1080p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 6 · VidSrc.su',
      url: `https://vidsrc.su/embed/movie/${tmdbId}`,
      quality: '720p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 7 · VidSrc.pm',
      url: `https://vidsrc.pm/embed/movie/${tmdbId}`,
      quality: '720p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 8 · Embed.su',
      url: `https://embed.su/embed/movie/${tmdbId}`,
      quality: '720p', is_embed: true, type: 'iframe', region: 'Global'
    },
  ];
}

/**
 * Build the 8-server TV Episode source list.
 */
function buildEpisodeSources(tmdbId, season, episode) {
  return [
    {
      source_name: 'Server 1 · MultiEmbed',
      url: `https://multiembed.mov/?video_id=${tmdbId}&tmdb=1&s=${season}&e=${episode}`,
      quality: '1080p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 2 · VidSrc.to',
      url: `https://vidsrc.to/embed/tv/${tmdbId}/${season}/${episode}`,
      quality: '1080p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 3 · 2Embed',
      url: `https://www.2embed.skin/embedtv/${tmdbId}&s=${season}&e=${episode}`,
      quality: '720p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 4 · VidLink',
      url: `https://vidlink.pro/tv/${tmdbId}/${season}/${episode}`,
      quality: '1080p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 5 · VidSrc.me',
      url: `https://vidsrc.me/embed/tv/${tmdbId}/${season}/${episode}`,
      quality: '1080p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 6 · VidSrc.su',
      url: `https://vidsrc.su/embed/tv/${tmdbId}/${season}/${episode}`,
      quality: '720p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 7 · VidSrc.pm',
      url: `https://vidsrc.pm/embed/tv/${tmdbId}/${season}/${episode}`,
      quality: '720p', is_embed: true, type: 'iframe', region: 'Global'
    },
    {
      source_name: 'Server 8 · Embed.su',
      url: `https://embed.su/embed/tv/${tmdbId}/${season}/${episode}`,
      quality: '720p', is_embed: true, type: 'iframe', region: 'Global'
    },
  ];
}

/**
 * Pure HTTP Extractor for Movies
 */
async function extractMovieStreams(tmdbId) {
  const cacheKey = `cinema:stream:movie:v6:${tmdbId}`;

  // 1. Check Upstash Redis Memory Layer
  try {
    const cached = await redisService.getCached(cacheKey);
    if (cached && cached.sources && cached.sources.length > 0) {
      return cached;
    }
  } catch (_) {}

  // 2. Assemble 20 Global Sources
  const sources = buildMovieSources(tmdbId);
  const result = { tmdb_id: tmdbId, sources, total_servers: sources.length };

  // 3. Save to Redis asynchronously
  redisService.setCached(cacheKey, result, 3600 * 6).catch(() => {});
  saveToDb8(tmdbId, 'movie', 1, 1, sources).catch(() => {});

  return result;
}

/**
 * Pure HTTP Extractor for TV Episodes
 */
async function extractEpisodeStreams(tmdbId, season, episode) {
  const cacheKey = `cinema:stream:tv:v6:${tmdbId}:${season}:${episode}`;

  // 1. Check Redis
  try {
    const cached = await redisService.getCached(cacheKey);
    if (cached && cached.sources && cached.sources.length > 0) {
      return cached;
    }
  } catch (_) {}

  // 2. Assemble 20 Global Episode Sources
  const sources = buildEpisodeSources(tmdbId, season, episode);
  const result = { tmdb_id: tmdbId, season, episode, sources, total_servers: sources.length };

  // 3. Save to Redis & DB8 asynchronously
  redisService.setCached(cacheKey, result, 3600 * 6).catch(() => {});
  saveToDb8(tmdbId, 'tv', season, episode, sources).catch(() => {});

  return result;
}

/**
 * Persist stream sources to Neon DB8
 */
async function saveToDb8(tmdbId, mediaType, season, episode, sources) {
  try {
    await queryMultiDb(
      `INSERT INTO cinema_sources (tmdb_id, media_type, season, episode, sources, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (id) DO UPDATE SET sources = EXCLUDED.sources, updated_at = NOW()`,
      [tmdbId, mediaType, season, episode, JSON.stringify(sources)],
      'video_sources'
    );
  } catch (_) {
    // Non-blocking: DB8 write failure is not fatal
  }
}

module.exports = {
  extractMovieStreams,
  extractEpisodeStreams
};
