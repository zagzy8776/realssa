/**
 * RealSSA Comment Assistant (aiCommentBotService.js)
 *
 * Responds when a reader explicitly tags @RealSSA_Bot.
 *
 * DE-LLM'D: no Gemini, no inference. The mention bot matches the reader's
 * message against the keyword table in commentBotIntents.js and answers ONLY
 * from columns on the article row (+ a "who else covered it" count). Unmatched
 * messages get one canned line — it can never hallucinate a fact.
 */

const { getAiPool, queryMultiDb } = require('../config/multiDb');
const { normalizeText, matchIntent, buildAnswer, CANNED_FALLBACK } = require('./commentBotIntents');

const BOT_NAME = '@RealSSA_Bot';
const MAX_COMMENT_LENGTH = 2000;

async function countSiblingCoverage(title) {
  try {
    const words = normalizeText(title, 120).split(/\s+/).filter(w => w.length >= 5).slice(0, 4);
    if (!words.length) return null;
    const tsQuery = words.map(w => `${w.replace(/[^a-zA-Z0-9]/g, '')}:*`).filter(Boolean).join(' | ');
    if (!tsQuery) return null;
    const res = await queryMultiDb(
      `SELECT COUNT(*)::int AS c FROM rss_articles
       WHERE to_tsvector('english', COALESCE(title,'')) @@ to_tsquery('english', $1)
         AND published_at > NOW() - INTERVAL '7 days'`,
      [tsQuery]
    );
    return res?.rows?.[0]?.c ?? null;
  } catch { return null; }
}

async function logMention(articleTitle, question, reply, matchedId) {
  try {
    const aiDb = getAiPool();
    await aiDb.query(`
      INSERT INTO ai_agent_memory (
        agent_name, action_type, target_id, input_summary, verification_result, confidence_score
      ) VALUES ($1, $2, $3, $4, $5, $6)
    `, [
      BOT_NAME, 'comment_reply_keyword',
      normalizeText(articleTitle, 100), normalizeText(question, 500),
      JSON.stringify({ reply, intent: matchedId || 'fallback' }),
      matchedId ? 0.95 : 0.4,
    ]);
  } catch { /* memory is best-effort */ }
}

/**
 * Handle a reader mention. `articleTitleOrRow` accepts either an article row
 * object (preferred — title/category/source_name/published_at/external_link/
 * summary) or a bare title string (back-compat), with `articleContext` as the
 * fallback excerpt.
 */
async function handleCommentBotMention(commentText, articleTitleOrRow, articleContext = '') {
  const rawComment = normalizeText(commentText, MAX_COMMENT_LENGTH);
  const article = (articleTitleOrRow && typeof articleTitleOrRow === 'object')
    ? articleTitleOrRow
    : { title: normalizeText(articleTitleOrRow, 300), excerpt: normalizeText(articleContext, 600) };

  if (!rawComment || !article.title) {
    return {
      success: false, author: BOT_NAME,
      reply: 'Please include the article context and your question so I can help.',
      timestamp: new Date().toISOString(),
    };
  }

  const userQuestion = normalizeText(rawComment.replace(/@RealSSA_Bot/gi, ''), 600) || 'please explain';
  const matched = matchIntent(userQuestion);
  const extras = {};
  if (matched?.id === 'sources') extras.coverage = await countSiblingCoverage(article.title);

  const reply = matched ? buildAnswer(matched.answer, article, extras) : CANNED_FALLBACK;
  await logMention(article.title, userQuestion, reply, matched?.id || 'fallback');

  return {
    success: true,
    author: `${BOT_NAME} (Official AI)`,
    reply,
    intent: matched?.id || 'fallback',
    timestamp: new Date().toISOString(),
  };
}

module.exports = { handleCommentBotMention, matchIntent, CANNED_FALLBACK };

