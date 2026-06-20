/**
 * Crux Orchestrator — main entry point.
 *
 * Pipeline:
 *   1. Load .env → process.env.OPENROUTER_API_KEY
 *   2. Slugify topic → output/<slug>
 *   3. Planner call → validated Plan JSON
 *   4. Spawn parallel writers (p-limit(5)) → one per chapter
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
const { renderMarkdown } = require('./assembly/renderMarkdown');
const { buildHTML } = require('./assembly/assemble');
const logger = require('./utils/logger');

const DEFAULT_CONCURRENCY = parseInt(process.env.CRUX_CONCURRENCY || '8', 10);

/**
 * Parse command line arguments.
 */
function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { topic: null, learnerContext: null };

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--topic' && i + 1 < args.length) {
      opts.topic = args[++i];
    } else if (args[i] === '--learner-context' && i + 1 < args.length) {
      opts.learnerContext = args[++i];
    }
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
async function run(topic, learnerContext) {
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
    planObj = await plan(topic, learnerContext);
    logger.success(`Plan generated: "${planObj.title}" — ${planObj.chapters.length} chapters, ${planObj.estimatedHours}h estimated`);
  } catch (err) {
    logger.error('Planner failed after all retries:', err.message);
    throw new Error(`Planner failed: ${err.message}`);
  }

  // ====== Stage 2: Parallel Writers ======
  logger.info(`Spawning ${planObj.chapters.length} writer agents (concurrency: ${DEFAULT_CONCURRENCY})...`);

  const limit = createSemaphore(DEFAULT_CONCURRENCY);

  const writeTasks = planObj.chapters.map((chapter, index) => {
    return limit(async () => {
      const md = await writeChapter(chapter, index, planObj.chapters.length);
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

  const settled = await Promise.allSettled(writeTasks);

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

  // ====== Stage 3: Assembly ======
  logger.info('Assembling HTML...');
  const html = buildHTML(planObj, results);

  // Write output
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outputFile = path.join(outputDir, `${slug}-${timestamp}.html`);
  const stableFile = path.join(outputDir, `${slug}.html`);

  fs.writeFileSync(outputFile, html, 'utf8');
  // Write the stable symlink as a copy (cross-platform safe)
  fs.writeFileSync(stableFile, html, 'utf8');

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
  logger.info('═══════════════════');

  return {
    plan: planObj,
    html,
    outputFile,
    failures: failureCount,
  };
}

// If run directly
if (require.main === module) {
  const opts = parseArgs();
  if (!opts.topic) {
    logger.error('Usage: node src/orchestrator.js --topic "Your Topic" [--learner-context "..."]');
    process.exit(1);
  }

  run(opts.topic, opts.learnerContext).then((result) => {
    process.exit(result.failures > 0 ? 1 : 0);
  }).catch((err) => {
    logger.error('Fatal error:', err.message);
    // Exit 2 for planner failure, 1 for other errors
    const exitCode = err.message && err.message.startsWith('Planner failed') ? 2 : 1;
    process.exit(exitCode);
  });
}

module.exports = { run };
