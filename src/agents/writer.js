/**
 * Writer agent — generates markdown for a single chapter.
 *
 * Calls deepseek/deepseek-v4-pro via OpenRouter, applies truncation and
 * required-trigger guards, retries on failure.
 */

const fs = require('fs');
const path = require('path');
const { chat } = require('./openrouter');
const { withRetry } = require('../utils/retry');
const logger = require('../utils/logger');

const promptPath = path.join(__dirname, '..', 'prompts', 'writer.prompt.txt');

let promptTemplate = null;

function getPromptTemplate() {
  if (!promptTemplate) {
    promptTemplate = fs.readFileSync(promptPath, 'utf8');
  }
  return promptTemplate;
}

/**
 * Splits the writer.prompt.txt into SYSTEM and USER parts.
 */
function splitPrompt(template) {
  const systemIdx = template.indexOf('SYSTEM\n');
  const userIdx = template.indexOf('USER\n');

  if (systemIdx === -1 || userIdx === -1) {
    // Fallback
    const parts = template.split('USER\n');
    if (parts.length >= 2) {
      const sys = parts[0].replace(/^SYSTEM\n?/, '').trim();
      const usr = parts.slice(1).join('USER\n').trim();
      return { system: sys, user: usr };
    }
    return { system: template, user: 'Write the chapter markdown.' };
  }

  const sysStart = systemIdx + 'SYSTEM\n'.length;
  const sysEnd = userIdx;
  const system = template.slice(sysStart, sysEnd).trim();

  const usrStart = userIdx + 'USER\n'.length;
  const user = template.slice(usrStart).trim();

  return { system, user };
}

/**
 * Truncation guard: if the returned markdown is shorter than ~1200 words
 * for a 3+ subchapter chapter, the writer may have truncated.
 */
function guardTruncation(md, chapter) {
  const subchapterCount = chapter.subchapters ? chapter.subchapters.length : 0;
  if (subchapterCount < 3) return; // only check for 3+ subchapter chapters

  const words = md.trim().split(/\s+/).length;
  if (words < 1200) {
    throw new Error(
      `Truncation guard: chapter has ${subchapterCount} subchapters but output is only ${words} words (minimum ~1200). ` +
      `Re-emit the full chapter without truncation.`
    );
  }
}

/**
 * Required-trigger presence guard: loose keyword match on each trigger's
 * noun phrase in the markdown. Heuristic and permissive.
 */
function guardRequiredTriggers(md, chapter) {
  const missingTriggers = [];

  if (chapter.subchapters) {
    for (const sub of chapter.subchapters) {
      if (!sub.requiredActiveRecallTriggers) continue;
      for (const trigger of sub.requiredActiveRecallTriggers) {
        // Extract key terms: first 3-4 significant words (skip common words)
        const words = trigger.toLowerCase().split(/\s+/);
        const significantWords = words.filter(w =>
          w.length > 3 &&
          !['that', 'this', 'with', 'from', 'have', 'what', 'when', 'where', 'which', 'would', 'could', 'should', 'your', 'their', 'there', 'about', 'each', 'the'].includes(w)
        );
        // Check if at least one significant word appears in the markdown
        const keyword = significantWords.slice(0, 3).join(' ');
        if (keyword && !md.toLowerCase().includes(keyword)) {
          // Try individual significant words
          const anyMatch = significantWords.slice(0, 4).some(w => md.toLowerCase().includes(w));
          if (!anyMatch) {
            missingTriggers.push(trigger);
          }
        }
      }
    }
  }

  if (missingTriggers.length > 0) {
    throw new Error(
      `Required trigger guard: ${missingTriggers.length} trigger(s) not found in output. ` +
      `Missing: ${missingTriggers.slice(0, 3).join('; ')}. ` +
      `Re-emit the chapter with ALL required active recall triggers embedded.`
    );
  }
}

/**
 * Main writer function.
 *
 * @param {object} chapter - The chapter object from the plan
 * @param {number} index - Zero-based chapter index
 * @param {number} total - Total number of chapters
 * @returns {Promise<string>} Markdown string
 */
async function writeChapter(chapter, index, total, options = {}) {
  const webSearch = Boolean(options.webSearch);

  const template = getPromptTemplate();
  const { system, user } = splitPrompt(template);

  const briefJson = JSON.stringify(chapter, null, 2);
  const userContent = user.replace('{{chapterBrief}}', briefJson);

  let messages = [
    { role: 'system', content: system },
    { role: 'user', content: userContent },
  ];

  const result = await withRetry(async () => {
    const chatOptions = {
      model: 'deepseek/deepseek-v4-pro',
      messages,
      temperature: 0.5,
      maxTokens: 12000,
    };

    if (webSearch) {
      chatOptions.tools = [{ type: 'openrouter:web_search', parameters: { max_results: 5 } }];
    }

    const md = await chat(chatOptions);

    // Run guards
    guardTruncation(md, chapter);
    guardRequiredTriggers(md, chapter);

    return md;
  }, {
    retries: 2,
    backoffBaseMs: 1000,
    onRetry: (err, attempt) => {
      logger.warn(`Writer for chapter "${chapter.id}" attempt ${attempt} failed: ${err.message}`);
      // Append correction note
      const correctionNote = `\n\n[ATTEMPT ${attempt + 1} CORRECTION] Your previous output was invalid: ${err.message}`;
      messages = [
        { role: 'system', content: system },
        { role: 'user', content: userContent + correctionNote },
      ];
    },
  });

  return result;
}

module.exports = { writeChapter };
