const { generateArticleInsights } = require('../backend/services/articleInsights.cjs');

const requestWindows = new Map();
function allowRequest(ip) {
  const now = Date.now();
  const key = String(ip || 'unknown').slice(0, 120);
  const recent = (requestWindows.get(key) || []).filter(time => now - time < 60_000);
  if (recent.length >= 6) return false;
  recent.push(now);
  requestWindows.set(key, recent);
  if (requestWindows.size > 5000) {
    for (const [address, times] of requestWindows) {
      if (!times.some(time => now - time < 60_000)) requestWindows.delete(address);
    }
  }
  return true;
}

function bodyOf(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch {}
  }
  return {};
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', 'https://www.realssanews.com.ng');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  if (!allowRequest(ip)) return res.status(429).json({ error: 'rate_limited', retryAfterSeconds: 60 });

  const body = bodyOf(req);
  const title = String(body.title || '').trim().slice(0, 400);
  const sourceText = String(body.sourceText || '').trim().slice(0, 12000);
  const category = String(body.category || 'news').trim().slice(0, 80);
  if (!title || !sourceText) return res.status(400).json({ error: 'Article title and source text are required' });

  try {
    const result = await generateArticleInsights({ title, sourceText, category });
    if (!result.generated && result.reason === 'insufficient_source') {
      return res.status(422).json({ error: 'insufficient_source', minimumWords: result.minimumWords });
    }
    if (!result.generated) return res.status(503).json({ error: 'ai_unavailable', retryable: true });
    return res.status(200).json(result);
  } catch (error) {
    console.error('[Article Insights] Generation failed:', error.message);
    return res.status(503).json({ error: 'insights_unavailable', retryable: true });
  }
};
