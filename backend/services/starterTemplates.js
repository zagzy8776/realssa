/** Discussion-starter logic — DE-LLM'd: pick a template variant, fill {entity}. */
const { TEMPLATES } = require('./starterTemplates.data');

const CATEGORY_ALIASES = {
  sports: 'sports', sport: 'sports', football: 'sports',
  politics: 'politics', 'nigerian-news': 'nigerian-news', nigeria: 'nigerian-news',
  crypto: 'crypto', bitcoin: 'crypto',
  tech: 'tech', technology: 'tech',
  business: 'business', finance: 'business',
  entertainment: 'entertainment', culture: 'entertainment',
};

const STOP = new Set(['the', 'a', 'an', 'after', 'as', 'in', 'on', 'at', 'to', 'for', 'of', 'and', 'or', 'but', 'with', 'is', 'are', 'was', 'were', 'how', 'why', 'what', 'when', 'who', 'new', 'says', 'say', 'has', 'have', 'will', 'can', 'over', 'from', 'by', 'into', 'that', 'this', 'it', 'its', 'be', 'been', 'his', 'her', 'their', 'amid', 'again']);

function extractEntity(title) {
  const clean = String(title || '').replace(/[“”"'’]/g, '').trim();
  if (!clean) return 'this one';
  const words = clean.split(/\s+/);
  const capRun = [];
  for (const w of words.slice(0, 10)) {
    const isCap = /^[A-Z]/.test(w);
    const isStop = STOP.has(w.toLowerCase());
    if (isCap && !isStop) capRun.push(w);
    else if (capRun.length && !isCap) break;
    else if (capRun.length === 0 && isStop) capRun.push(w);
  }
  if (capRun.length) return capRun.slice(0, 4).join(' ').replace(/[.,;:]+$/, '');
  const meaningful = words.filter(w => !STOP.has(w.toLowerCase())).slice(0, 3);
  return meaningful.length ? meaningful.join(' ') : 'this story';
}

function categoryKey(category) {
  const c = String(category || '').toLowerCase().trim();
  return CATEGORY_ALIASES[c] || 'default';
}

/** Build a starter. Returns { text, key, index } (also used for de-dupe). */
function buildStarter(title, category, rng = Math.random) {
  const key = categoryKey(category);
  const pool = TEMPLATES[key] || TEMPLATES.default;
  const idx = Math.floor(rng() * pool.length) % pool.length;
  const entity = extractEntity(title);
  const text = pool[idx].replace(/\{entity\}/g, entity);
  return { text, key, index: idx };
}

module.exports = { TEMPLATES, extractEntity, buildStarter, categoryKey };
