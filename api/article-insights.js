const { generateArticleInsights } = require('../backend/services/articleInsights.cjs');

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
