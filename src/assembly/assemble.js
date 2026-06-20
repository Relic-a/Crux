/**
 * HTML assembly — builds the final single-file HTML output.
 *
 * Takes a plan object and chapter results array, builds TOC,
 * wraps chapters, fills the template, and returns the complete HTML string.
 */

const fs = require('fs');
const path = require('path');

const templatePath = path.join(__dirname, 'template.html');
const stylesPath = path.join(__dirname, '..', 'assets', 'styles.css');
const appJsPath = path.join(__dirname, '..', 'assets', 'app.js');

/**
 * HTML-escape a string for use in HTML text content and attributes.
 */
function esc(str) {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Build the TOC (Table of Contents) HTML from the plan.
 * Nested <details> per chapter with difficulty badge and subchapter links.
 */
function buildTOC(plan) {
  const chapters = plan.chapters;
  if (!chapters || chapters.length === 0) return '';

  let html = '';

  for (const chapter of chapters) {
    html += `<details>\n`;
    html += `  <summary>${esc(chapter.title)} <span class="diff-badge">d${chapter.difficulty}</span></summary>\n`;

    // Chapter link
    html += `  <a href="#${chapter.id}">${esc(chapter.title)} (overview)</a>\n`;

    // Subchapter links
    if (chapter.subchapters) {
      for (const sub of chapter.subchapters) {
        html += `  <a href="#${sub.id}">${esc(sub.title)}</a>\n`;
      }
    }

    html += `</details>\n`;
  }

  return html;
}

/**
 * Inject subchapter IDs into <h2> elements in rendered HTML.
 * The writer outputs `## Subchapter Title` headings in the same order
 * as the subchapters array. We inject id="chXX-sYY" into each <h2>
 * so TOC anchor links work.
 *
 * @param {string} html - Rendered chapter HTML
 * @param {Array} subchapters - Array of subchapter objects with `id` field
 * @returns {string} HTML with injected IDs
 */
function injectSubchapterIds(html, subchapters) {
  if (!subchapters || subchapters.length === 0) return html;

  let idx = 0;
  return html.replace(/<h2\b([^>]*)>/gi, (match, attrs) => {
    if (idx < subchapters.length) {
      const subId = subchapters[idx].id;
      idx++;
      // Only inject id if not already present
      if (!/\sid\s*=/.test(attrs)) {
        return `<h2${attrs} id="${subId}">`;
      }
    }
    return match;
  });
}

/**
 * Build the chapter section wrapper HTML for a single chapter result.
 *
 * @param {object} result - { id, title, index, total, html, prev, next, subchapters }
 */
function wrapChapterSection(result) {
  const { id, title, index, total, html, prev, next, subchapters } = result;

  // Inject subchapter IDs into <h2> headings so TOC links work
  let processedHtml = subchapters ? injectSubchapterIds(html, subchapters) : html;

  let navHtml = '<nav class="chapter-nav">';

  if (prev) {
    navHtml += `<a class="prev" href="#${prev.id}">← Previous: ${esc(prev.title)}</a>`;
  } else {
    navHtml += '<span class="prev disabled"></span>';
  }

  if (next) {
    navHtml += `<a class="next" href="#${next.id}">Next: ${esc(next.title)} →</a>`;
  } else {
    navHtml += '<span class="next disabled">End of map</span>';
  }

  navHtml += '</nav>';

  return `
<section class="chapter" id="${id}" data-chapter="${index + 1}" data-total="${total}">
  ${processedHtml}
  ${navHtml}
</section>`;
}

/**
 * Build a failed chapter placeholder section.
 *
 * @param {object} chapter - The chapter object from the plan
 * @param {number} index - Zero-based chapter index
 * @param {number} total - Total number of chapters
 * @param {object|null} prev - Previous chapter { id, title }
 * @param {object|null} next - Next chapter { id, title }
 * @param {string} errorMessage - Error reason (redacted)
 */
function buildFailedChapter(chapter, index, total, prev, next, errorMessage) {
  const briefJson = JSON.stringify(chapter, null, 2);
  const escapedBrief = briefJson
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  let navHtml = '<nav class="chapter-nav">';
  if (prev) {
    navHtml += `<a class="prev" href="#${prev.id}">← Previous: ${esc(prev.title)}</a>`;
  } else {
    navHtml += '<span class="prev disabled"></span>';
  }
  if (next) {
    navHtml += `<a class="next" href="#${next.id}">Next: ${esc(next.title)} →</a>`;
  } else {
    navHtml += '<span class="next disabled">End of map</span>';
  }
  navHtml += '</nav>';

  return `
<section class="chapter chapter--failed" id="${chapter.id}" data-chapter="${index + 1}" data-total="${total}">
  <h1>${esc(chapter.title)}</h1>
  <div class="callout callout--error">
    <p>This chapter could not be generated after retries. The planner's brief was valid; the writer agent failed.</p>
    <p>Error: ${esc(errorMessage)}</p>
    <details><summary>Planner brief (for manual regeneration)</summary><pre>${escapedBrief}</pre></details>
  </div>
  ${navHtml}
</section>`;
}

/**
 * Build the complete HTML document.
 *
 * @param {object} plan - The validated plan object
 * @param {Array} chapterResults - Array of settled results from Promise.allSettled.
 *   Each entry is either:
 *   - { status: 'fulfilled', value: { id, title, index, total, html, prev, next } }
 *   - { status: 'rejected', reason: Error, chapter: chapter object }
 * @returns {string} The complete HTML string
 */
function buildHTML(plan, chapterResults) {
  const toc = buildTOC(plan);

  // Build a lookup for chapter subchapters by id
  const chapterMap = new Map();
  for (const ch of plan.chapters) {
    chapterMap.set(ch.id, ch);
  }

  // Sort chapter results by index for correct ordering
  const sorted = [...chapterResults].sort((a, b) => {
    const idxA = a.status === 'fulfilled' ? a.value.index : a.chapterIndex;
    const idxB = b.status === 'fulfilled' ? b.value.index : b.chapterIndex;
    return idxA - idxB;
  });

  // Build chapters HTML
  let chaptersHtml = '';
  for (const result of sorted) {
    if (result.status === 'fulfilled') {
      // Enrich with subchapters for heading ID injection
      const chapter = chapterMap.get(result.value.id);
      const enriched = {
        ...result.value,
        subchapters: chapter ? chapter.subchapters : [],
      };
      chaptersHtml += wrapChapterSection(enriched) + '\n';
    } else {
      // Failed result: extract chapter info from the result
      const ch = result.chapter;
      const idx = result.chapterIndex;
      const total = plan.chapters.length;
      const prev = idx > 0 ? { id: plan.chapters[idx - 1].id, title: plan.chapters[idx - 1].title } : null;
      const next = idx < total - 1 ? { id: plan.chapters[idx + 1].id, title: plan.chapters[idx + 1].title } : null;
      const errMsg = result.reason ? (result.reason.message || 'Unknown error') : 'Unknown error';
      chaptersHtml += buildFailedChapter(ch, idx, total, prev, next, errMsg) + '\n';
    }
  }

  // Read static assets
  const styles = fs.readFileSync(stylesPath, 'utf8');
  const appJs = fs.readFileSync(appJsPath, 'utf8');
  let tpl = fs.readFileSync(templatePath, 'utf8');

  // Replace placeholders. {{title}} appears more than once in the template
  // (<title> tag and the sidebar meta summary), so replace every occurrence.
  tpl = tpl
    .replace(/\{\{title\}\}/g, esc(plan.title))
    .replace(/\{\{description\}\}/g, esc(plan.description))
    .replace('{{targetAudience}}', esc(plan.targetAudience))
    .replace('{{prerequisites}}', esc((plan.prerequisites || []).join(', ')))
    .replace('{{estimatedHours}}', String(plan.estimatedHours))
    .replace('__TOC__', toc)
    .replace('__CHAPTERS_HTML__', chaptersHtml)
    .replace('__STYLES__', styles)
    .replace('__APP_JS__', appJs);

  return tpl;
}

module.exports = { buildHTML, esc };
