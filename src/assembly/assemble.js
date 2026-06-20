/**
 * HTML assembly — builds course HTML output.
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
function chapterPageName(chapterId) {
  return `${chapterId}.html`;
}

function resolvePageHref(id, pageLinks) {
  if (!pageLinks || !pageLinks.has(id)) return `#${id}`;
  return pageLinks.get(id);
}

function buildTOC(plan, generatedChallenges = [], pageLinks = null) {
  const chapters = plan.chapters;
  if (!chapters || chapters.length === 0) return '';
  const challengesByChapter = groupChallengesByChapter(generatedChallenges);

  let html = '';

  for (const chapter of chapters) {
    html += `<details>\n`;
    html += `  <summary>${esc(chapter.title)} <span class="diff-badge">d${chapter.difficulty}</span></summary>\n`;

    // Chapter link
    html += `  <a href="${esc(resolvePageHref(chapter.id, pageLinks))}">${esc(chapter.title)} (overview)</a>\n`;

    // Subchapter links
    if (chapter.subchapters) {
      for (const sub of chapter.subchapters) {
        const chapterHref = resolvePageHref(chapter.id, pageLinks);
        const href = chapterHref.startsWith('#') ? `#${sub.id}` : `${chapterHref}#${sub.id}`;
        html += `  <a href="${esc(href)}">${esc(sub.title)}</a>\n`;
      }
    }

    const chapterChallenges = challengesByChapter.get(chapter.id) || [];
    for (const challenge of chapterChallenges) {
      html += `  <a href="#${challenge.value.id}" class="toc-challenge">Challenge: ${esc(challenge.value.title)}</a>\n`;
    }

    html += `</details>\n`;
  }

  return html;
}

function groupChallengesByChapter(generatedChallenges = []) {
  const grouped = new Map();
  for (const result of generatedChallenges) {
    if (result.status !== 'fulfilled' || !result.brief) continue;
    const key = result.brief.afterChapterId;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(result);
  }
  return grouped;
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
function wrapChapterSection(result, pageLinks = null) {
  const { id, title, index, total, html, prev, next, subchapters } = result;

  // Inject subchapter IDs into <h2> headings so TOC links work
  let processedHtml = subchapters ? injectSubchapterIds(html, subchapters) : html;

  let navHtml = '<nav class="chapter-nav">';

  if (prev) {
    navHtml += `<a class="prev" href="${esc(resolvePageHref(prev.id, pageLinks))}">← Previous: ${esc(prev.title)}</a>`;
  } else {
    navHtml += '<span class="prev disabled"></span>';
  }

  if (next) {
    navHtml += `<a class="next" href="${esc(resolvePageHref(next.id, pageLinks))}">Next: ${esc(next.title)} →</a>`;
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

function buildChallengeSection(result, courseTitle) {
  const challenge = result.value;
  const brief = result.brief;
  const questionHtml = challenge.questions.map((question, index) => `
    <section class="challenge-question">
      <h3>Problem ${index + 1}: ${esc(question.title)}</h3>
      <p>${esc(question.prompt)}</p>
      <details>
        <summary>Hint</summary>
        <p>${esc(question.hint)}</p>
      </details>
      <p class="expected-deliverable"><b>Expected deliverable:</b> ${esc(question.expectedDeliverable)}</p>
    </section>`).join('\n');

  const checklistHtml = (challenge.submissionChecklist || [])
    .map(item => `<li>${esc(item)}</li>`)
    .join('');

  return `
<section class="challenge" id="${esc(challenge.id)}" data-challenge-id="${esc(challenge.id)}" data-course-title="${esc(courseTitle)}">
  <div class="challenge-kicker">Coursework after ${esc(brief.afterChapterId)} · d${esc(String(brief.difficulty))} · ${esc(String(challenge.estimatedMinutes))} min</div>
  <h1>${esc(challenge.title)}</h1>
  <p class="challenge-intro">${esc(challenge.intro)}</p>
  ${questionHtml}
  <div class="submission-checklist">
    <h3>Before you submit</h3>
    <ul>${checklistHtml}</ul>
  </div>
  <form class="challenge-review-form" data-challenge-id="${esc(challenge.id)}">
    <label for="${esc(challenge.id)}-answer">Your work</label>
    <textarea id="${esc(challenge.id)}-answer" name="answer" rows="8" placeholder="Paste your reasoning, proof, notes, or code here. You can also attach files."></textarea>
    <label class="file-input">
      <span>Attach files</span>
      <input type="file" name="files" multiple />
    </label>
    <button type="submit">Review my work</button>
    <output class="challenge-review-output" aria-live="polite"></output>
  </form>
</section>`;
}

function buildFailedChallenge(result) {
  const brief = result.brief;
  const errMsg = result.reason ? (result.reason.message || 'Unknown error') : 'Unknown error';
  return `
<section class="challenge challenge--failed" id="${esc(brief.id)}">
  <div class="challenge-kicker">Coursework after ${esc(brief.afterChapterId)}</div>
  <h1>${esc(brief.title)}</h1>
  <div class="callout callout--error">
    <p>This challenge could not be generated after retries.</p>
    <p>Error: ${esc(errMsg)}</p>
  </div>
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
function buildFailedChapter(chapter, index, total, prev, next, errorMessage, pageLinks = null) {
  const briefJson = JSON.stringify(chapter, null, 2);
  const escapedBrief = briefJson
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  let navHtml = '<nav class="chapter-nav">';
  if (prev) {
    navHtml += `<a class="prev" href="${esc(resolvePageHref(prev.id, pageLinks))}">← Previous: ${esc(prev.title)}</a>`;
  } else {
    navHtml += '<span class="prev disabled"></span>';
  }
  if (next) {
    navHtml += `<a class="next" href="${esc(resolvePageHref(next.id, pageLinks))}">Next: ${esc(next.title)} →</a>`;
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
function renderTemplate(plan, toc, bodyHtml, courseManifest) {
  const styles = fs.readFileSync(stylesPath, 'utf8');
  const appJs = fs.readFileSync(appJsPath, 'utf8');
  let tpl = fs.readFileSync(templatePath, 'utf8');

  return tpl
    .replace(/\{\{title\}\}/g, esc(plan.title))
    .replace(/\{\{description\}\}/g, esc(plan.description))
    .replace('{{targetAudience}}', esc(plan.targetAudience))
    .replace('{{prerequisites}}', esc((plan.prerequisites || []).join(', ')))
    .replace('{{estimatedHours}}', String(plan.estimatedHours))
    .replace('__TOC__', toc)
    .replace('__CHAPTERS_HTML__', bodyHtml)
    .replace('__COURSE_MANIFEST__', () => courseManifest.replace(/</g, '\\u003c'))
    .replace('__STYLES__', () => styles)
    .replace('__APP_JS__', () => appJs);
}

function normalizeChapterResults(plan, chapterResults) {
  const chapterMap = new Map();
  for (const ch of plan.chapters) {
    chapterMap.set(ch.id, ch);
  }

  return [...chapterResults].sort((a, b) => {
    const idxA = a.status === 'fulfilled' ? a.value.index : a.chapterIndex;
    const idxB = b.status === 'fulfilled' ? b.value.index : b.chapterIndex;
    return idxA - idxB;
  }).map(result => {
    if (result.status === 'fulfilled') {
      const chapter = chapterMap.get(result.value.id);
      return {
        status: 'fulfilled',
        value: {
          ...result.value,
          subchapters: chapter ? chapter.subchapters : [],
        },
      };
    }
    return result;
  });
}

function buildCourseManifest(plan, generatedChallenges = []) {
  return JSON.stringify({
    title: plan.title,
    challenges: generatedChallenges
      .filter(result => result.status === 'fulfilled')
      .map(result => ({
        id: result.value.id,
        title: result.value.title,
        afterChapterId: result.brief.afterChapterId,
      })),
  });
}

function buildHTML(plan, chapterResults, generatedChallenges = []) {
  const toc = buildTOC(plan, generatedChallenges);
  const challengesByChapter = groupChallengesByChapter(generatedChallenges);
  const sorted = normalizeChapterResults(plan, chapterResults);

  // Build chapters HTML
  let chaptersHtml = '';
  for (const result of sorted) {
    if (result.status === 'fulfilled') {
      chaptersHtml += wrapChapterSection(result.value) + '\n';
      const chapterChallenges = challengesByChapter.get(result.value.id) || [];
      for (const challengeResult of chapterChallenges) {
        chaptersHtml += buildChallengeSection(challengeResult, plan.title) + '\n';
      }
    } else {
      // Failed result: extract chapter info from the result
      const ch = result.chapter;
      const idx = result.chapterIndex;
      const total = plan.chapters.length;
      const prev = idx > 0 ? { id: plan.chapters[idx - 1].id, title: plan.chapters[idx - 1].title } : null;
      const next = idx < total - 1 ? { id: plan.chapters[idx + 1].id, title: plan.chapters[idx + 1].title } : null;
      const errMsg = result.reason ? (result.reason.message || 'Unknown error') : 'Unknown error';
      chaptersHtml += buildFailedChapter(ch, idx, total, prev, next, errMsg) + '\n';
      const chapterChallenges = challengesByChapter.get(ch.id) || [];
      for (const challengeResult of chapterChallenges) {
        chaptersHtml += challengeResult.status === 'fulfilled'
          ? buildChallengeSection(challengeResult, plan.title) + '\n'
          : buildFailedChallenge(challengeResult) + '\n';
      }
    }
  }

  const orphanedFailedChallenges = generatedChallenges.filter(result => (
    result.status === 'rejected' &&
    result.brief &&
    !challengesByChapter.has(result.brief.afterChapterId)
  ));
  for (const challengeResult of orphanedFailedChallenges) {
    chaptersHtml += buildFailedChallenge(challengeResult) + '\n';
  }

  return renderTemplate(plan, toc, chaptersHtml, buildCourseManifest(plan, generatedChallenges));
}

function buildChapterPages(plan, chapterResults, generatedChallenges = [], options = {}) {
  const baseHref = options.baseHref || '';
  const indexHref = options.indexHref || null;
  const sorted = normalizeChapterResults(plan, chapterResults);
  const pageLinks = new Map();
  for (const chapter of plan.chapters) {
    pageLinks.set(chapter.id, `${baseHref}${chapterPageName(chapter.id)}`);
  }

  const toc = buildTOC(plan, generatedChallenges, pageLinks);
  const challengesByChapter = groupChallengesByChapter(generatedChallenges);
  const courseManifest = buildCourseManifest(plan, generatedChallenges);
  const pages = [];

  for (const result of sorted) {
    let filename;
    let bodyHtml;
    let sourceId;

    if (result.status === 'fulfilled') {
      filename = chapterPageName(result.value.id);
      sourceId = result.value.id;
      bodyHtml = wrapChapterSection(result.value, pageLinks);

      const chapterChallenges = challengesByChapter.get(result.value.id) || [];
      for (const challengeResult of chapterChallenges) {
        bodyHtml += '\n' + buildChallengeSection(challengeResult, plan.title);
      }
    } else {
      const ch = result.chapter;
      const idx = result.chapterIndex;
      const total = plan.chapters.length;
      const prev = idx > 0 ? { id: plan.chapters[idx - 1].id, title: plan.chapters[idx - 1].title } : null;
      const next = idx < total - 1 ? { id: plan.chapters[idx + 1].id, title: plan.chapters[idx + 1].title } : null;
      const errMsg = result.reason ? (result.reason.message || 'Unknown error') : 'Unknown error';
      filename = chapterPageName(ch.id);
      sourceId = ch.id;
      bodyHtml = buildFailedChapter(ch, idx, total, prev, next, errMsg, pageLinks);
    }

    pages.push({
      filename,
      chapterId: sourceId,
      html: renderTemplate(plan, toc, bodyHtml, courseManifest),
    });
  }

  const firstPage = pages.length > 0 ? pages[0].filename : 'ch01.html';
  const firstHref = indexHref || firstPage;
  const indexHtml = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=${esc(firstHref)}"><title>${esc(plan.title)}</title></head><body><p><a href="${esc(firstHref)}">Open course</a></p></body></html>`;

  return { indexHtml, pages, firstPage };
}

module.exports = { buildHTML, buildChapterPages, esc };
