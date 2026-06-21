/**
 * Crux Orchestrator — main entry point.
 *
 * Pipeline:
 *   1. Load .env → process.env.OPENROUTER_API_KEY
 *   2. Slugify topic → output/<slug>
 *   3. Planner call → validated Plan JSON
 *   4. Spawn parallel writers + challenge generators (CRUX_CONCURRENCY, default 25)
 *   5. Assemble HTML → write output/<slug>.html
 *   6. Print run summary
 *
 * Usage:
 *   node src/orchestrator.js --topic "Linear Algebra" [--learner-context "..."]
 */

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { slugify } = require('./utils/slugify');
const { createSemaphore } = require('./utils/concurrency');
const { plan } = require('./agents/planner');
const { writeChapter } = require('./agents/writer');
const { generateChallenge } = require('./agents/challenge');
const { renderMarkdown } = require('./assembly/renderMarkdown');
const { buildChapterPages } = require('./assembly/assemble');
const logger = require('./utils/logger');

const DEFAULT_CONCURRENCY = parseInt(process.env.CRUX_CONCURRENCY || '25', 10);

/**
 * Parse command line arguments.
 */
function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { topic: null, learnerContext: null, includeChallenges: false, webSearch: false };

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--topic' && i + 1 < args.length) {
      opts.topic = args[++i];
    } else if (args[i] === '--learner-context' && i + 1 < args.length) {
      opts.learnerContext = args[++i];
    } else if (args[i] === '--include-challenges') {
      opts.includeChallenges = true;
    } else if (args[i] === '--web-search') {
      opts.webSearch = true;
    }
  }

  // Also check environment variable
  if (process.env.CRUX_WEB_SEARCH === 'true') {
    opts.webSearch = true;
  }

  return opts;
}

/**
 * Main orchestrator function.
 *
 * @param {string} topic - The learning topic
 * @param {string} [learnerContext] - Optional learner context
 * @returns {Promise<{ plan: object, html: string, outputFile: string, failures: number }>}
 */
async function run(topic, learnerContext, options = {}) {
  const includeChallenges = Boolean(options.includeChallenges);
  const webSearch = Boolean(options.webSearch);
  // Validate API key
  if (!process.env.OPENROUTER_API_KEY) {
    throw new Error('OPENROUTER_API_KEY is not set. Create a .env file with: OPENROUTER_API_KEY=sk-or-v1-...');
  }

  logger.info(`Starting Crux pipeline for topic: "${topic}"`);

  // Slugify topic for output filename
  const slug = slugify(topic);
  if (!slug) {
    throw new Error('Could not generate a valid slug from the topic name.');
  }

  logger.info(`Output slug: ${slug}`);

  // Ensure output directory exists
  const outputDir = path.join(process.cwd(), 'output');
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  // ====== Stage 1: Planner ======
  logger.info('Calling planner agent...');
  let planObj;
  try {
    planObj = await plan(topic, learnerContext, { includeChallenges, webSearch });
    logger.success(`Plan generated: "${planObj.title}" — ${planObj.chapters.length} chapters, ${planObj.estimatedHours}h estimated`);
    if (includeChallenges) {
      logger.success(`Challenge briefs planned: ${(planObj.challenges || []).length}`);
    }
  } catch (err) {
    logger.error('Planner failed after all retries:', err.message);
    throw new Error(`Planner failed: ${err.message}`);
  }

  // ====== Stage 2: Parallel Writers + Challenge Generation ======
  logger.info(`Spawning ${planObj.chapters.length} writer agents (concurrency: ${DEFAULT_CONCURRENCY})...`);

  const limit = createSemaphore(DEFAULT_CONCURRENCY);

  const writeTasks = planObj.chapters.map((chapter, index) => {
    return limit(async () => {
      const md = await writeChapter(chapter, index, planObj.chapters.length, { webSearch });
      const html = renderMarkdown(md);
      const prev = index > 0
        ? { id: planObj.chapters[index - 1].id, title: planObj.chapters[index - 1].title }
        : null;
      const next = index < planObj.chapters.length - 1
        ? { id: planObj.chapters[index + 1].id, title: planObj.chapters[index + 1].title }
        : null;
      return {
        id: chapter.id,
        title: chapter.title,
        index,
        total: planObj.chapters.length,
        html,
        prev,
        next,
      };
    });
  });

  const writersPromise = Promise.allSettled(writeTasks);

  let challengesPromise = Promise.resolve([]);
  if (includeChallenges && planObj.challenges && planObj.challenges.length > 0) {
    logger.info(`Generating ${planObj.challenges.length} challenge set(s) with MiniMax-M3 in parallel...`);
    const challengeTasks = planObj.challenges.map(challengeBrief => {
      return limit(async () => generateChallenge(planObj, challengeBrief));
    });
    challengesPromise = Promise.allSettled(challengeTasks);
  }

  const [settled, challengeSettled] = await Promise.all([writersPromise, challengesPromise]);

  // Attach chapter info to rejected results for the assembler
  const results = settled.map((result, index) => {
    if (result.status === 'rejected') {
      return {
        status: 'rejected',
        reason: result.reason,
        chapter: planObj.chapters[index],
        chapterIndex: index,
      };
    }
    return { status: 'fulfilled', value: result.value };
  });

  const failureCount = results.filter(r => r.status === 'rejected').length;
  const successCount = results.filter(r => r.status === 'fulfilled').length;

  logger.info(`Writers completed: ${successCount}/${planObj.chapters.length} chapters generated successfully.`);
  if (failureCount > 0) {
    logger.warn(`${failureCount} chapter(s) failed. Placeholder sections will be inserted.`);
    for (const r of results) {
      if (r.status === 'rejected') {
        logger.warn(`  - ${r.chapter.id} "${r.chapter.title}": ${r.reason ? r.reason.message : 'Unknown error'}`);
      }
    }
  }

  let challenges = [];
  if (includeChallenges && planObj.challenges && planObj.challenges.length > 0) {
    challenges = challengeSettled.map((result, index) => {
      const brief = planObj.challenges[index];
      if (result.status === 'fulfilled') {
        return { status: 'fulfilled', value: result.value, brief };
      }
      return { status: 'rejected', reason: result.reason, brief };
    });

    const challengeSuccessCount = challenges.filter(r => r.status === 'fulfilled').length;
    logger.info(`Challenges completed: ${challengeSuccessCount}/${planObj.challenges.length} generated successfully.`);
    for (const r of challenges) {
      if (r.status === 'rejected') {
        logger.warn(`  - ${r.brief.id} "${r.brief.title}": ${r.reason ? r.reason.message : 'Unknown error'}`);
      }
    }
  }

  // ====== Stage 3: Assembly ======
  logger.info('Assembling chapter pages...');

  // Write output
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const courseId = `${slug}-${timestamp}`;
  const courseDir = path.join(outputDir, courseId);
  const stableDir = path.join(outputDir, slug);
  fs.mkdirSync(courseDir, { recursive: true });
  fs.mkdirSync(stableDir, { recursive: true });

  const pages = buildChapterPages(planObj, results, challenges, {
    indexHref: `/courses/${encodeURIComponent(courseId)}/ch01.html`,
  });
  const stablePages = buildChapterPages(planObj, results, challenges, {
    indexHref: `/courses/${encodeURIComponent(courseId)}/ch01.html`,
  });
  const outputFile = path.join(courseDir, 'index.html');
  const stableFile = path.join(stableDir, 'index.html');

  fs.writeFileSync(outputFile, pages.indexHtml, 'utf8');
  for (const page of pages.pages) {
    fs.writeFileSync(path.join(courseDir, page.filename), page.html, 'utf8');
  }
  fs.writeFileSync(stableFile, stablePages.indexHtml, 'utf8');
  for (const page of stablePages.pages) {
    fs.writeFileSync(path.join(stableDir, page.filename), page.html, 'utf8');
  }

  const courseRecord = {
    id: courseId,
    topic,
    title: planObj.title,
    description: planObj.description,
    createdAt: new Date().toISOString(),
    includeChallenges,
    outputFile,
    stableFile,
    outputDir: courseDir,
    stableDir,
    firstPage: pages.firstPage,
    pageFiles: pages.pages.map(page => page.filename),
    slug,
    chapters: planObj.chapters.length,
    challenges: challenges.filter(r => r.status === 'fulfilled').length,
  };
  fs.writeFileSync(
    path.join(outputDir, `${courseRecord.id}.course.json`),
    JSON.stringify({
      ...courseRecord,
      plan: planObj,
      generatedChallenges: challenges,
    }, null, 2),
    'utf8'
  );
  updateCourseIndex(outputDir, courseRecord);

  logger.success(`Output written to: ${outputFile}`);
  logger.success(`Stable link: ${stableFile}`);

  // ====== Stage 4: Summary ======
  const totalSubchapters = planObj.chapters.reduce((sum, ch) => sum + (ch.subchapters ? ch.subchapters.length : 0), 0);
  logger.info('');
  logger.info('═══ Run Summary ═══');
  logger.info(`  Topic:      ${topic}`);
  logger.info(`  Plan:       ${planObj.title}`);
  logger.info(`  Chapters:   ${successCount}/${planObj.chapters.length} generated`);
  logger.info(`  Subchapters: ${totalSubchapters} total`);
  logger.info(`  Est. hours: ${planObj.estimatedHours}h`);
  logger.info(`  Output:     ${outputFile}`);
  if (failureCount > 0) {
    logger.warn(`  Failures:   ${failureCount} chapter(s) — see details above`);
  }
  if (includeChallenges) {
    logger.info(`  Challenges: ${courseRecord.challenges}/${(planObj.challenges || []).length} generated`);
  }
  logger.info('═══════════════════');

  return {
    plan: planObj,
    html: pages.indexHtml,
    outputFile,
    courseRecord,
    challenges,
    failures: failureCount,
  };
}

function updateCourseIndex(outputDir, courseRecord) {
  const indexPath = path.join(outputDir, 'course-index.json');
  let records = [];
  if (fs.existsSync(indexPath)) {
    try {
      records = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      if (!Array.isArray(records)) records = [];
    } catch (err) {
      records = [];
    }
  }
  records = records.filter(record => record.id !== courseRecord.id);
  records.unshift(courseRecord);
  fs.writeFileSync(indexPath, JSON.stringify(records.slice(0, 100), null, 2), 'utf8');
}

// If run directly
if (require.main === module) {
  const opts = parseArgs();
  if (!opts.topic) {
    logger.error('Usage: node src/orchestrator.js --topic "Your Topic" [--learner-context "..."] [--include-challenges] [--web-search]');
    process.exit(1);
  }

  run(opts.topic, opts.learnerContext, { includeChallenges: opts.includeChallenges, webSearch: opts.webSearch }).then((result) => {
    process.exit(result.failures > 0 ? 1 : 0);
  }).catch((err) => {
    logger.error('Fatal error:', err.message);
    // Exit 2 for planner failure, 1 for other errors
    const exitCode = err.message && err.message.startsWith('Planner failed') ? 2 : 1;
    process.exit(exitCode);
  });
}

module.exports = { run };
