const axios = require('axios');

/**
 * REALSSA INTERNET SPORTS CRAWLING BOT
 * Crawls 8 live sports feed sources in parallel with fixture matching,
 * HLS stream resolution, and automatic feed enrichment.
 */

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.5',
};

const CRAWL_INTERVAL_LIVE = 60 * 1000;
const CRAWL_INTERVAL_IDLE = 5 * 60 * 1000;

// Source 1: Sofascore live matches (API endpoint)
async function crawlSofascoreMatches() {
  try {
    const resp = await axios.get('https://api.sofascore.com/api/v1/events?onlyLive=true&sports=football,basketball,tennis,icehockey,volleyball,handball,baseball,motorsport,fight,cycling', {
      headers: BROWSER_HEADERS, timeout: 8000,
    });
    if (!resp.data?.events) return [];
    return resp.data.events.map(ev => ({
      home: ev.homeTeam?.name || null, away: ev.awayTeam?.name || null,
      homeCrest: ev.homeTeam?.id ? `https://api.sofascore.com/api/v1/team/${ev.homeTeam.id}/image` : null,
      awayCrest: ev.awayTeam?.id ? `https://api.sofascore.com/api/v1/team/${ev.awayTeam.id}/image` : null,
      homeScore: ev.homeScore ?? 0, awayScore: ev.awayScore ?? 0,
      source: 'sofascore', league: ev.tournament?.name || '', sport: ev.sport?.name || 'Football',
      kickoff: new Date(ev.startTimestamp * 1000).toISOString(),
      isLive: ev.status?.code === 6 || ev.status?.code === 31 || ev.status?.code === 60 || ev.status?.code === 70,
      status: ev.status?.code === 6 || ev.status?.code === 31 ? 'live' : ev.status?.code === 10 || ev.status?.code === 70 ? 'finished' : 'scheduled',
      id: `sofascore:${ev.id}`, event: `${ev.homeTeam?.name || ''} vs ${ev.awayTeam?.name || ''}`,
    }));
  } catch (e) { console.warn('[sportsBot] Sofascore crawl failed:', e.message); return []; }
}

// Source 3: YouTube live sports
async function crawlYouTubeSports() {
  try {
    const resp = await axios.get('https://www.youtube.com/results?search_query=live+sports+football+basketball', {
      headers: BROWSER_HEADERS, timeout: 8000,
    });
    const html = String(resp.data || '');
    const streams = [];
    const streamRegex = /"videoId":"([a-zA-Z0-9_-]{11})"[^}]*?"title":\{"runs":\[\{"text":"([^"]+)"/g;
    let streamMatch;
    while ((streamMatch = streamRegex.exec(html)) !== null) {
      const [_, videoId, title] = streamMatch;
      streams.push({
        source: 'youtube', videoId, title,
        streamUrl: `https://www.youtube.com/watch?v=${videoId}`,
        embedUrl: `https://www.youtube.com/embed/${videoId}?autoplay=1`,
        isLive: title.toLowerCase().includes('live'),
      });
    }
    return streams;
  } catch (e) { console.warn('[sportsBot] YouTube crawl failed:', e.message); return []; }
}