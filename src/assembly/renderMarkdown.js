/**
 * Markdown renderer — server-side rendering with marked + KaTeX extension.
 *
 * Pre-processes ```mermaid and ```svg blocks into placeholder tokens,
 * renders markdown with marked, restores tokens, and sanitizes output.
 */

const { Marked } = require('marked');
const katexExtension = require('marked-katex-extension');
const { sanitize } = require('../assembly/sanitize');

// Configure marked
const marked = new Marked();
marked.use({ gfm: true, breaks: false });
marked.use(katexExtension({ throwOnError: false, output: 'html' }));

/**
 * Pre-process markdown: extract ```mermaid and ```svg blocks to placeholder tokens.
 *
 * @param {string} md - Raw markdown
 * @returns {{ processed: string, tokens: Map<string, string> }}
 */
function preprocess(md) {
  const tokens = new Map();
  let counter = 0;

  let processed = md;

  // Extract ```mermaid ... ``` blocks
  // Use HTML comment tokens that marked leaves alone
  processed = processed.replace(/```mermaid\s*\n([\s\S]*?)```/g, (match, code) => {
    const token = `<!--CRUX_MERMAID_${counter}-->`;
    const escaped = code.trim()
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    tokens.set(token, `<pre class="mermaid">${escaped}</pre>`);
    counter++;
    return token;
  });

  // Extract ```svg ... ``` blocks
  processed = processed.replace(/```svg\s*\n([\s\S]*?)```/g, (match, code) => {
    const token = `<!--CRUX_SVG_${counter}-->`;
    tokens.set(token, `<div class="svg-frame">${code.trim()}</div>`);
    counter++;
    return token;
  });

  return { processed, tokens };
}

/**
 * Restore placeholder tokens in rendered HTML.
 *
 * @param {string} html - Rendered HTML with tokens
 * @param {Map<string, string>} tokens - Token mapping
 * @returns {string} HTML with tokens restored
 */
function restoreTokens(html, tokens) {
  let result = html;
  for (const [token, replacement] of tokens) {
    result = result.replace(token, replacement);
  }
  return result;
}

/**
 * Render markdown to HTML.
 *
 * @param {string} md - Raw markdown string
 * @returns {string} Sanitized HTML
 */
function renderMarkdown(md) {
  if (!md || typeof md !== 'string') return '';

  // Pre-process: protect mermaid and svg blocks
  const { processed, tokens } = preprocess(md);

  // Render with marked
  let html = marked.parse(processed);

  // Restore tokens
  html = restoreTokens(html, tokens);

  // Sanitize
  html = sanitize(html);

  return html;
}

/**
 * Render markdown and wrap in a chapter section HTML block.
 *
 * @param {string} md - Raw markdown string
 * @param {string} chapterId - Chapter ID (e.g., 'ch01')
 * @param {number} index - Zero-based chapter index
 * @param {number} total - Total chapters
 * @param {object|null} prevChapter - Previous chapter { id, title } or null
 * @param {object|null} nextChapter - Next chapter { id, title } or null
 * @returns {string} Complete chapter section HTML
 */
function renderMarkdownWithChapter(md, chapterId, index, total, prevChapter, nextChapter) {
  const bodyHtml = renderMarkdown(md);

  // Build prev/next nav
  let navHtml = '<nav class="chapter-nav">';

  if (prevChapter) {
    navHtml += `<a class="prev" href="#${prevChapter.id}">← Previous: ${escapeHtml(prevChapter.title)}</a>`;
  } else {
    navHtml += '<span class="prev disabled"></span>';
  }

  if (nextChapter) {
    navHtml += `<a class="next" href="#${nextChapter.id}">Next: ${escapeHtml(nextChapter.title)} →</a>`;
  } else {
    navHtml += '<span class="next disabled">End of map</span>';
  }

  navHtml += '</nav>';

  return `
<section class="chapter" id="${chapterId}" data-chapter="${index + 1}" data-total="${total}">
  ${bodyHtml}
  ${navHtml}
</section>`;
}

/**
 * HTML-escape a string for use in attributes.
 */
function escapeHtml(str) {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

module.exports = { renderMarkdown, renderMarkdownWithChapter };
