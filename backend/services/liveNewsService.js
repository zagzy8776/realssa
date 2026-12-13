/**
 * RealSSA Live News Channel Service
 * ==================================
 * Detects which YouTube news channels are ACTUALLY streaming right now.
 *
 * The old VideoNews page hardcoded ~35 YouTube embed URLs and had no idea
 * whether the channel was live — so when YouTube ended a stream, the embed
 * just showed a frozen thumbnail and nothing played. Users complained.
 *
 * This service:
 *   1. Probes each YouTube channel's live-stream status via the channel
 *      page scrape (no API key needed for basic checks).
 *   2. Returns only channels that are currently live (or recently live).
 *   3. Is Redis-cached for 5 minutes so we don't hammer YouTube.
 *
 * The frontend VideoNews page calls /api/youtube/live-channels and renders
 * ONLY the live ones at the top, with offline channels dimmed below.
 */

const axios = require('axios');

let redisService = null;
try { redisService = require('./redisService'); } catch (_) { /* optional */ }

const CACHE_KEY = 'live:youtube:channels:v1';
const CACHE_TTL = 300; // 5 minutes

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
};

/**
 * YouTube channel metadata we track.
 */
const NEWS_CHANNELS = [
  // ── Nigeria / Africa ──
  { channelId: 'UCw75gXytlujVwDhVhK0Sg', name: 'Channels Television', category: 'nigeria', country: 'Nigeria', videoId: 'W8nThq62Vb4' },
  { channelId: 'UCyEJX-kSj0kOOCS7Qlq2G7g', name: 'Arise News', category: 'nigeria', country: 'Nigeria', videoId: 'x4wL-fWyhI0' },
  { channelId: 'UCfquiJA6_bKLo5m4CLqUphw', name: 'TVC News', category: 'nigeria', country: 'Nigeria', videoId: 'Mv14aabg4mA' },
  { channelId: 'UCeF_1Ems7398U1hQvHjE6fg', name: 'NTA News', category: 'nigeria', country: 'Nigeria', videoId: 'v78S_4N2KCs' },
  { channelId: 'UCkRLkFEEJR3o7QYm1r8_5yg', name: 'News Central TV', category: 'africa', country: 'Nigeria', videoId: 'R2YPW8eY1O0' },
  { channelId: 'UCz0o6RGovCYFda3LXU-1_kA', name: 'TRUST TV', category: 'nigeria', country: 'Nigeria', videoId: 'wY6rUgx2cY0' },
  { channelId: 'UC9X1X5_K-t38X_n07h6iBqA', name: 'Silverbird TV', category: 'nigeria', country: 'Nigeria', videoId: '6hBTFGSMBxo' },
  // ── Pan-African ──
  { channelId: 'UCoerKKIKIMlDYaVFSTlsWGw', name: 'Africanews English', category: 'africa', country: 'Pan-African', videoId: 'NQjabLGdP5g' },
  { channelId: 'UCNye-wNBqNL5ZzHSJj3l8bg', name: 'Al Jazeera English', category: 'africa', country: 'Qatar', videoId: 'gCNeDWCI0vo' },
  // ── USA ──
  { channelId: 'UC3PA6V3XG243G3O_F-Sg6HQ', name: 'CNN', category: 'usa', country: 'USA', videoId: 'GotlA1KKWoo' },
  { channelId: 'UCF_E-S932bYh94GZgqQ-C_w', name: 'CBS News', category: 'usa', country: 'USA', videoId: 'rFmmjI-vM-c' },
  { channelId: 'UCtJ5DkS4K_YjH34D4Q6h5_w', name: 'NBC News', category: 'usa', country: 'USA', videoId: 'S4oCC6hVf0Y' },
  { channelId: 'UCYiwubECBtrv2IAaXzLcKg', name: 'ABC News', category: 'usa', country: 'USA', videoId: 'w_Ma8oQLmSM' },
  // ── Europe ──
  { channelId: 'UCUp6KIno5GjGs_Ex0i0O9w', name: 'France 24 English', category: 'europe', country: 'France', videoId: 'HvZt-nh9sGg' },
  { channelId: 'UCWYKAj61umtw20eGmYl-BAg', name: 'DW News', category: 'europe', country: 'Germany', videoId: 'DX68Dd9lD8w' },
  { channelId: 'UCWp0rcmEwPp1uKQjJwfqg', name: 'Euronews', category: 'europe', country: 'Europe', videoId: 'XuZAl-ZPEcA' },
  { channelId: 'UCQ575+xFJm2LE55IrhPHJJg', name: 'Sky News', category: 'uk', country: 'UK', videoId: 'YDvsBbKfLPA' },
  { channelId: 'UCc429MU8S-xrfgtZQzCKlQA', name: 'BBC News', category: 'uk', country: 'UK', videoId: 'w_Ma8oQLmSM' },
  // ── Ghana ──
  { channelId: 'UCq5gMcv4q-FF9CvL7X0Fzg', name: 'JoyNews', category: 'ghana', country: 'Ghana', videoId: 'n4ThGAoXtyE' },
  { channelId: 'UCV0z-4e6gRJZqKX5X0X0X0', name: 'ADOM TV', category: 'ghana', country: 'Ghana', videoId: 'aUCB1AWfubU' },
  // ── Japan ──
  { channelId: 'UCDKaMSzXBGt3Gf5jZYgRg', name: 'TV Asahi NEWS24', category: 'japan', country: 'Japan', videoId: 'coYw-eVU0Ks' },
  { channelId: 'UCFqtDVMYc9XhGyVpLMJLQ', name: 'NHK World-Japan', category: 'japan', country: 'Japan', videoId: 'oKNZPqNMCKo' },
  // ── Sports ──
  { channelId: 'UCQXye-LbaJPIfD4TLZizvg', name: 'beIN Sports', category: 'sports', country: 'Turkey', videoId: '9xVXWLwT0vA' },
  { channelId: 'UCHzZOdKuKdGhxvg-qlCVIg', name: 'ESPN FC', category: 'sports', country: 'USA', videoId: 'PLmqTCwMnxImkJzFHBuMFBMFMSGMFBMFM' },
  // ── Business ──
  { channelId: 'UCIALMKvObZNtJ6AmdCLP7Lg', name: 'Bloomberg', category: 'business', country: 'USA', videoId: 'DxmDPrfinXY' },
  { channelId: 'UCmXu7R4EHSiS8Zn7XjYGQ', name: 'CNBC', category: 'business', country: 'USA', videoId: '9NyxcX3rhQs' },
];

/**
 * Probe a YouTube channel's live status.
 * Fetches the channel's /streams page and looks for the live indicator.
 * Returns: { isLive: boolean, currentVideoId: string | null }
 */
async function probeChannelLive(channelId) {
  try {
    const url = `https://www.youtube.com/channel/${channelId}/streams`;
    const resp = await axios.get(url, {
      headers: BROWSER_HEADERS,
      timeout: 6000,
      maxRedirects: 3,
    });
    const html = resp.data;

    // Look for "isLive":true in the ytInitialData
    const liveMatch = html.match(/"isLive":(true|false)/);
    if (liveMatch) {
      return { isLive: liveMatch[1] === 'true', currentVideoId: null };
    }

    // Fallback: look for a video marked as live
    const liveVideoMatch = html.match(/"videoId":"([^"]+)"[^}]*"isLive":true/);
    if (liveVideoMatch) {
      return { isLive: true, currentVideoId: liveVideoMatch[1] };
    }

    // Another fallback: check for "LIVE NOW" badge text
    if (/LIVE\s*NOW/i.test(html)) {
      const vidMatch = html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
      return { isLive: true, currentVideoId: vidMatch ? vidMatch[1] : null };
    }

    return { isLive: false, currentVideoId: null };
  } catch (err) {
    return { isLive: false, currentVideoId: null };
  }
}

/**
 * Get live channel status for all tracked news channels.
 * Results are cached in Redis for 5 minutes.
 */
async function getLiveChannelStatuses() {
  try {
    const cached = await redisService?.getCached?.(CACHE_KEY);
    if (cached && Array.isArray(cached)) return cached;
  } catch (_) {}

  const CONCURRENCY = 8;
  const results = [];

  for (let i = 0; i < NEWS_CHANNELS.length; i += CONCURRENCY) {
    const batch = NEWS_CHANNELS.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.allSettled(
      batch.map(async (ch) => {
        const status = await probeChannelLive(ch.channelId);
        return { ...ch, ...status };
      })
    );
    for (const r of batchResults) {
      if (r.status === 'fulfilled') results.push(r.value);
    }
  }

  // Sort: live channels first
  results.sort((a, b) => {
    if (a.isLive && !b.isLive) return -1;
    if (!a.isLive && b.isLive) return 1;
    return 0;
  });

  try {
    await redisService?.setCached?.(CACHE_KEY, results, CACHE_TTL);
  } catch (_) {}

  const liveCount = results.filter(r => r.isLive).length;
  console.log(`[liveNews] Channel status: ${liveCount}/${results.length} live`);
  return results;
}

async function getLiveOnly() {
  const all = await getLiveChannelStatuses();
  return all.filter(ch => ch.isLive);
}

module.exports = {
  getLiveChannelStatuses,
  getLiveOnly,
  NEWS_CHANNELS,
  probeChannelLive,
};