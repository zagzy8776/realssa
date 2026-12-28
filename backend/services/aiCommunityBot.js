/**
 * AI Community & Conversation Bot (aiCommunityBot.js)
 * 
 * Features:
 * 1. AI Discussion Starter Generator: Analyzes new breaking stories and posts an engaging,
 *    thought-provoking discussion prompt at the top of the comment section.
 * 2. Real-Time Comment Moderation: Evaluates user comments before publication to filter
 *    out spam, financial scams, hate speech, and bot abuse automatically.
 */

const { callGeminiJSON } = require('./aiAgentService');
const { buildStarter } = require('./starterTemplates');

// Simple in-process counter so a silent failure (0 starters posted) shows up
// in logs / the /api/sports/accuracy-style dashboards.
const starterStats = { attempted: 0, posted: 0, skippedExisting: 0, failed: 0 };


const DISCUSSION_STARTER_PROMPT = (title, summary, category) => [
  'You are the Senior Community Editor for RealSSA News, Africa\'s leading digital news platform.',
  'Analyze the following news article and generate a short, engaging, thought-provoking discussion starter question for the comment section.',
  '',
  `Title: "${title}"`,
  `Summary: "${summary}"`,
  `Category: ${category}`,
  '',
  'Editorial Instructions:',
  '- Write 1 or 2 engaging sentences inviting everyday readers to share their opinion.',
  '- Be neutral, friendly, and respectful.',
  '- Use 1 natural emoji.',
  '- End with a call to action like: "Share your thoughts below! 👇" or "What is your take on this? Let us know below! 👇"',
  '',
  'Return JSON: { "starter_text": "The short discussion prompt text" }'
].join('\n');

const MODERATION_PROMPT = (author, content) => [
  'You are an Automated AI Comment Moderator for RealSSA News.',
  'Evaluate the following user comment for compliance with editorial community standards.',
  '',
  `Author: "${author}"`,
  `Comment Content: "${content}"`,
  '',
  'Flag and reject the comment if it contains:',
  '1. Financial scams, WhatsApp money doubling schemes, crypto giveaways, or spam URLs.',
  '2. Severe hate speech, harassment, slurs, or explicit threats of violence.',
  '3. Complete random gibberish (e.g. "asdfghjkl", "123123123").',
  '',
  'Return JSON:',
  '{',
  '  "approved": boolean,',
  '  "reason": "Clean" | "Spam/Scam" | "Hate Speech" | "Gibberish"',
  '}'
].join('\n');

/**
 * Generate and insert an AI Discussion Starter comment for an article.
 * @param {object} pool - PostgreSQL pool connection
 * @param {string|number} articleId - Raw article ID
 * @param {string} title - Article title
 * @param {string} summary - Article summary
 * @param {string} category - Article category
 */
async function generateDiscussionStarter(pool, articleId, title, summary, category) {
  if (!pool || !articleId || !title) return null;
  starterStats.attempted++;

  try {
    // Check if a starter comment already exists for this article
    const existing = await pool.query(
      `SELECT id FROM comments WHERE article_id = $1 AND is_ai_starter = true LIMIT 1`,
      [`${articleId}`]
    );

    if (existing.rows.length > 0) { starterStats.skippedExisting++; return null; }

    // DE-LLM'D: template bank, slot-filled from the headline. No generation.
    const { text: starterText } = buildStarter(title, category);
    if (!starterText) { starterStats.failed++; return null; }

    // Ensure comments table has necessary columns
    await pool.query(`
      CREATE TABLE IF NOT EXISTS comments (
        id SERIAL PRIMARY KEY,
        article_id TEXT NOT NULL,
        author VARCHAR(200) NOT NULL,
        content TEXT NOT NULL,
        likes INTEGER DEFAULT 0,
        is_ai_starter BOOLEAN DEFAULT false,
        status VARCHAR(50) DEFAULT 'approved',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Insert AI Discussion Starter (kept: seeded 5 likes + is_ai_starter flag)
    const insertRes = await pool.query(
      `INSERT INTO comments (article_id, author, content, likes, is_ai_starter, status, created_at)
       VALUES ($1, 'RealSSA Editor AI 💬', $2, 5, true, 'approved', NOW())
       RETURNING id`,
      [`${articleId}`, starterText]
    );

    // Also write to the reader-facing external_comments table so the starter
    // is actually visible (the /api/external-comments surface reads that one).
    // Best-effort: a missing table/columns must not fail the starter.
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS external_comments (
          id BIGSERIAL PRIMARY KEY, article_id TEXT NOT NULL, author_name VARCHAR(100) NOT NULL,
          content TEXT NOT NULL, parent_id BIGINT NULL, likes INTEGER NOT NULL DEFAULT 0,
          is_bot BOOLEAN NOT NULL DEFAULT FALSE, bot_key TEXT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(
        `INSERT INTO external_comments (article_id, author_name, content, likes, is_bot, bot_key)
         VALUES ($1, 'RealSSA Editor 💬', $2, 5, true, 'discussion-starter')`,
        [`${articleId}`, starterText]
      );
    } catch (extErr) {
      console.warn('[AI Community Bot] external_comments mirror skipped:', extErr.message);
    }

    starterStats.posted++;
    console.log(`💬 [AI Community Bot] Posted discussion starter for article ${articleId}: "${starterText.slice(0, 50)}..." (posted=${starterStats.posted} attempted=${starterStats.attempted})`);
    return insertRes.rows[0]?.id || null;
  } catch (err) {
    starterStats.failed++;
    console.error('❌ [AI Community Bot] Discussion starter error:', err.message,
      `(posted=${starterStats.posted} attempted=${starterStats.attempted})`);
    return null;
  }
}

/**
 * Moderate a user-submitted comment in real-time.
 * @param {string} author - Author name
 * @param {string} content - Comment text
 * @returns {Promise<{approved: boolean, reason: string}>}
 */
async function moderateUserComment(author, content) {
  if (!content || content.trim().length < 2) {
    return { approved: false, reason: 'Comment too short' };
  }

  // Fast-path regex checks for obvious spam/scams before hitting AI
  const SPAM_REGEX = /(whatsapp\s*group|\+234\d{10}|make\s*\$\d+.*day|crypto\s*giveaway|telegram\s*t\.me)/i;
  if (SPAM_REGEX.test(content)) {
    return { approved: false, reason: 'Spam/Scam link detected' };
  }

  try {
    const result = await callGeminiJSON(
      'You are an Automated Comment Moderator.',
      MODERATION_PROMPT(author || 'Anonymous', content),
      { maxTokens: 150, temperature: 0.1 }
    );

    if (result && typeof result.approved === 'boolean') {
      return {
        approved: result.approved,
        reason: result.reason || (result.approved ? 'Clean' : 'Violates community guidelines')
      };
    }
  } catch (err) {
    console.warn('[AI Community Bot] Moderation fallback to basic checks:', err.message);
  }

  // Safe fallback if AI is unavailable: approve unless basic spam keywords exist
  return { approved: true, reason: 'Clean' };
}

module.exports = { generateDiscussionStarter, moderateUserComment, starterStats };
