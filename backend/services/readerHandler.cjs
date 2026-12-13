const { cleanArticleText, copiesSource } = require('./articleContent.cjs');
const { extractArticle } = require('./extractor');
const { findSavedArticle, savedArticleResponse, saveEnrichment } = require('./savedReader.cjs');

function sendJson(res, status, payload) {
  res.status(status);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.end(JSON.stringify(payload));
}

function normalizeBody(body) {
  if (!body) return {};
  if (typeof body === 'object') return body;
  try { return JSON.parse(body); } catch { return {}; }
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

module.exports = async function handler(req, res) {
  const startedAt = Date.now();
  function summaryTelemetry(kind, extra = {}) {
    // The reader is also used by server-to-server callers. Do not couple its
    // response path to the browser beacon/database telemetry transport.
    // Metadata is returned to the client for its existing module-event path.
    return { kind, latencyMs: Date.now() - startedAt, ...extra };
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  const body = normalizeBody(req.body);
  // Other consumers use extraction for image recovery and previews.
  function sendArticle(payload) {
    if (body.mode === 'source') {
      const sourceText = String(payload.sourceText || payload.textContent || '').trim();
      if (sourceText.split(/\\s+/).filter(Boolean).length < 80) return sendJson(res, 422, { error: 'Insufficient publisher article text', retryable: true });
      return sendJson(res, 200, { sourceText, title: payload.title, siteName: payload.siteName, sourceUrl: payload.sourceUrl });
    }
    if (body.mode !== 'summary') return sendJson(res, 200, payload);
    if (payload.contentKind === 'summary') {
      const telemetry = summaryTelemetry('full-summary', { cache: true });
      return sendJson(res, 200, { ...payload, excerpt: payload.textContent.slice(0, 240), byline: 'RealSSA', telemetry });
    }
    // Never discard useful publisher/RSS text. The client can render this as a
    // clearly labelled quick summary while a later retry or background job
    // produces the fully rewritten RealSSA report.
    if (payload.content && payload.textContent) {
      const telemetry = summaryTelemetry('quick-summary', { cache: false });
      return sendJson(res, 200, {
        ...payload,
        contentKind: 'quick-summary',
        summaryPending: true,
        byline: 'RealSSA quick summary',
        retryable: true,
        telemetry,
      });
    }
    return sendJson(res, 200, {
      contentKind: 'unavailable', title: payload.title, image: payload.image,
      articleId: payload.articleId, siteName: payload.siteName, retryable: true,
    });
  }
  const rawUrl = String(body.url || '').trim();
  let fallbackText = String(body.fallbackText || body.excerpt || '').trim();
  let fallbackImage = body.fallbackImage || body.image || null;
  let fallbackTitle = body.fallbackTitle || body.title || null;

  if (!rawUrl) {
    return sendJson(res, 400, { error: 'url is required' });
  }

  let target;
  try {
    target = new URL(rawUrl);
    if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Unsupported protocol');
  } catch {
    return sendJson(res, 400, { error: 'Invalid article URL' });
  }

  const sourceThread = 'rss-' + require('crypto').createHash('sha1').update(rawUrl.split('#')[0]).digest('hex').slice(0, 16);
  const saved = await findSavedArticle(target.toString());
  const savedResponse = savedArticleResponse(saved, target.toString());
  if (body.mode !== 'source' && savedResponse && saved?.ai_summary && savedResponse.textContent.split(/\s+/).length >= 25 && !copiesSource(savedResponse.textContent, cleanArticleText(saved.full_content || saved.original_excerpt))) return sendArticle({ ...savedResponse, contentKind: 'summary', articleId: savedResponse.articleId || sourceThread });
  fallbackText = saved?.original_excerpt || fallbackText || '';
  fallbackImage = fallbackImage || saved?.image || null;
  fallbackTitle = fallbackTitle || saved?.title || null;

  try {
    let generated = false;
    let article = saved?.full_content && saved.full_content.split(/\s+/).length >= 80
      ? { ...savedResponse, textContent: saved.full_content, htmlContent: savedResponse?.content, partial: false }
      : await extractArticle(target.toString(), {
      fallbackText,
      fallbackImage,
      fallbackTitle,
    }).catch(error => {
      if (body.mode !== 'summary' || cleanArticleText(fallbackText).split(/\s+/).length < 80) throw error;
      return { title: fallbackTitle, textContent: fallbackText, partial: true };
    });

    if (article) article.textContent = cleanArticleText(article.textContent);
    if (!article || !article.textContent || article.textContent.trim().length < 20) {
      // Absolute last resort: still return something readable if client sent excerpt/title
      const rescue = cleanArticleText(fallbackText || fallbackTitle).split(/\s+/).slice(0, 55).join(' ');
      if (rescue.length >= 15) {
        return sendArticle({
          articleId: saved?.id ? `rss-${saved.id}` : sourceThread,
          title: fallbackTitle || target.hostname,
          content: `<p>${escapeHtml(rescue)}</p>`,
          textContent: rescue,
          length: rescue.length,
          excerpt: rescue.slice(0, 240),
          byline: '',
          dir: 'ltr',
          siteName: target.hostname.replace(/^www\./, ''),
          lang: 'en',
          publishedTime: '',
          image: fallbackImage || null,
          sourceUrl: target.toString(),
          partial: true,
        });
      }

      return sendJson(res, 422, {
        error: 'Article content could not be extracted',
        url: target.toString(),
        retryable: true,
      });
    }

    if (body.mode === 'source') {
      return sendArticle({
        title: article.title || fallbackTitle || target.hostname,
        sourceText: article.textContent,
        siteName: article.siteName || target.hostname.replace(/^www\\./, ''),
        sourceUrl: article.sourceUrl || target.toString(),
      });
    }

    if ((!article.partial || body.mode === 'summary') && article.textContent.split(/\s+/).length >= 80) {
      try {
        const { generateAIAnalysis, rewriteArticle } = require('./summariser');
        const source = article.textContent;
        // Use the dedicated grounded article writer first; summaries are the fallback.
        const rewrittenHtml = await rewriteArticle(article.title || fallbackTitle, source);
        const rewrittenText = cleanArticleText(rewrittenHtml || '');
        if (rewrittenHtml && rewrittenText.split(/\s+/).length >= 80 && !copiesSource(rewrittenText, source)) {
          generated = true;
          article = { ...article, textContent: rewrittenText, htmlContent: rewrittenHtml };
        } else {
          const analysis = await generateAIAnalysis(article.title || fallbackTitle, source);
          if (analysis.generated) {
            generated = true;
            article = { ...article, textContent: analysis.summary,
              htmlContent: analysis.summary.split(/\n\s*\n/).map(p => `<p>${escapeHtml(p)}</p>`).join('') };
          }
        }
        await saveEnrichment(target.toString(), { title: article.title || fallbackTitle, source: article.partial ? null : source.slice(0, 24000), summary: generated ? article.textContent : null, image: article.image || fallbackImage });
      } catch (error) { console.warn('[Reader] Enrichment unavailable:', error.code || error.name); }
    }
    const text = generated ? article.textContent.trim() : article.textContent.trim().split(/\s+/).slice(0, 55).join(" ");
    return sendArticle({
      articleId: saved?.id ? `rss-${saved.id}` : sourceThread,
      title: article.title || fallbackTitle || target.hostname,
      contentKind: generated ? 'summary' : (body.mode === 'summary' ? 'quick-summary' : 'source-preview'),
      summaryPending: body.mode === 'summary' && !generated,
      content: text.split(/\n\s*\n/).map(p => `<p>${escapeHtml(p)}</p>`).join(''),
      textContent: text,
      length: text.length,
      excerpt: article.excerpt || text.slice(0, 240),
      byline: article.byline || '',
      dir: 'ltr',
      siteName: article.siteName || target.hostname.replace(/^www\./, ''),
      lang: 'en',
      publishedTime: article.publishedTime || '',
      image: article.image || fallbackImage || null,
      sourceUrl: article.sourceUrl || target.toString(),
      partial: Boolean(article.partial),
    });
  } catch (error) {
    console.error('[Vercel Extract] Extraction failed:', error.message);
    const rescue = cleanArticleText(fallbackText || fallbackTitle).split(/\s+/).slice(0, 55).join(' ');
    if (rescue.length >= 15) {
      return sendArticle({
        articleId: saved?.id ? `rss-${saved.id}` : sourceThread,
        title: fallbackTitle || target.hostname,
        content: `<p>${escapeHtml(rescue)}</p>`,
        textContent: rescue,
        length: rescue.length,
        excerpt: rescue.slice(0, 240),
        byline: '',
        dir: 'ltr',
        siteName: target.hostname.replace(/^www\./, ''),
        lang: 'en',
        publishedTime: '',
        image: fallbackImage || null,
        sourceUrl: target.toString(),
        partial: true,
      });
    }
    return sendJson(res, 502, {
      error: 'Publisher could not be read right now',
      url: target.toString(),
      retryable: true,
    });
  }
};
