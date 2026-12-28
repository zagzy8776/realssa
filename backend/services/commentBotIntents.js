/**
 * Keyword router for @RealSSA_Bot — DE-LLM'd.
 *
 * A table of intents that answer ONLY from columns we already hold on an
 * article row (title / category / source / published_at / external_link /
 * summary). No inference, so it cannot hallucinate a fact. Anything unmatched
 * gets one canned line.
 */
const CANNED_FALLBACK = "I've logged that for the desk — full story is at the link above.";

const INTENTS = [
  { id: 'sources', test: /\b(how many sources?|how many outlets?|who else|other (sources|outlets|reports)|source count|multiple sources?)\b/i, answer: 'sources' },
  { id: 'published_when', test: /\b(when|what time|what date|how (old|long ago)|were this (posted|published)|published|posted)\b/i, answer: 'published' },
  { id: 'category', test: /\b(what category|which section|what section|what desk)\b/i, answer: 'category' },
  { id: 'original_link', test: /\b(where('?s| is) the original|original (link|url|source)|the source link|read the original|link to (the )?source)\b/i, answer: 'original' },
  { id: 'confirmed', test: /\b(is (this|it) confirmed|confirmed\?|unconfirmed|verified|fact[- ]?checked|official)\b/i, answer: 'confirmed' },
  { id: 'who_source', test: /\b(who wrote|who reported|which (outlet|publisher|site|source)|what (outlet|publisher|site)|source name|where('?s| is) (this|it) from)\b/i, answer: 'source_name' },
  { id: 'summary', test: /\b(summar(y|ise|ize)|what('?s| is) it about|what happened|tl;?dr|in short|brief)\b/i, answer: 'summary' },
  { id: 'explain', test: /\b(explain|what does (this|it) mean|break (it )?down|make sense|context)\b/i, answer: 'explain' },
  { id: 'are_you_ai', test: /\b(are you (a )?(bot|ai|robot|real)|is this (a )?bot|are you human)\b/i, answer: 'are_you_ai' },
  { id: 'more_story', test: /\b(more (on this|details)|follow[- ]?up|update on|any update|newer|latest on this)\b/i, answer: 'more' },
];

function normalizeText(value, maxLength) {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function matchIntent(message) {
  const text = normalizeText(message, 2000);
  for (const intent of INTENTS) {
    if (intent.test.test(text)) return intent;
  }
  return null;
}

function fmtDate(publishedAt) {
  if (!publishedAt) return null;
  try {
    const d = new Date(publishedAt);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleString('en-NG', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' });
  } catch { return null; }
}

function buildAnswer(intent, article, extras = {}) {
  const title = article.title || 'this story';
  const category = (article.category || 'news').replace(/-/g, ' ');
  const source = article.source_name || article.author || 'an unspecified source';
  const link = article.external_link || article.externalLink || null;
  const summary = normalizeText(article.ai_summary || article.excerpt || article.original_excerpt || '', 240);

  switch (intent) {
    case 'sources': {
      const n = extras.coverage;
      if (n && n > 1) return `I'm seeing ${n} recent RealSSA items on this topic over the last week. The full story is at the link above.`;
      return `Our record shows one RealSSA item on this: "${title}". The full story is at the link above.`;
    }
    case 'published': {
      const d = fmtDate(article.published_at || article.date || article.publishedAt);
      return d ? `That was published ${d} (Lagos time).` : `The publish timestamp isn't on the record for this one — the story is at the link above.`;
    }
    case 'category': return `It's filed under “${category}”.`;
    case 'original': return link ? `Original source link: ${link}` : `We don't have the original link on this record — the story is at the link above.`;
    case 'confirmed': return `It's running as a standard ${category} item from ${source}; we haven't tagged it as unconfirmed. Treat it as reported, not official, until a second source lands.`;
    case 'source_name': return `This item is credited to ${source}.`;
    case 'summary': return summary ? `In short: ${summary}` : `The record is titled “${title}”.`;
    case 'explain': return `Plain read: ${summary || `“${title}”`} — that's the whole of what the record says.`;
    case 'are_you_ai': return `Yes — I'm @RealSSA_Bot, an automated RealSSA assistant. Every answer here is read straight from the article record, not generated.`;
    case 'more': return link ? `More on this: ${link}` : `Nothing newer on this record yet — check the link above for the latest.`;
    default: return CANNED_FALLBACK;
  }
}

module.exports = { INTENTS, CANNED_FALLBACK, normalizeText, matchIntent, buildAnswer, fmtDate };
