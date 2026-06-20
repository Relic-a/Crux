/**
 * Planner agent — generates a learning plan from a topic.
 *
 * Calls deepseek/deepseek-v4-pro via OpenRouter with json_schema structured output
 * and response-healing plugin for reliable JSON parsing.
 */

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const { chat } = require('./openrouter');
const { withRetry } = require('../utils/retry');
const logger = require('../utils/logger');

const schemaPath = path.join(__dirname, '..', 'schemas', 'plan.schema.json');
const planSchema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

const ajv = new Ajv({ allErrors: true });
const validateSchema = ajv.compile(planSchema);

const promptPath = path.join(__dirname, '..', 'prompts', 'planner.prompt.txt');

let promptTemplate = null;

function getPromptTemplate() {
  if (!promptTemplate) {
    promptTemplate = fs.readFileSync(promptPath, 'utf8');
  }
  return promptTemplate;
}

/**
 * Splits the planner.prompt.txt into SYSTEM and USER parts.
 * Uses the exact 'SYSTEM' and 'USER' separators from the template.
 */
function splitPrompt(template) {
  const systemIdx = template.indexOf('SYSTEM\n');
  const userIdx = template.indexOf('USER\n');

  if (systemIdx === -1 || userIdx === -1) {
    // Fallback: SYSTEM at top, USER at bottom
    const parts = template.split('USER\n');
    if (parts.length >= 2) {
      const sys = parts[0].replace(/^SYSTEM\n?/, '').trim();
      const usr = parts.slice(1).join('USER\n').trim();
      return { system: sys, user: usr };
    }
    // No split found, treat everything as system
    return { system: template, user: 'TOPIC: {{topic}}' };
  }

  // Extract SYSTEM block (from after SYSTEM\n to before USER\n)
  const sysStart = systemIdx + 'SYSTEM\n'.length;
  const sysEnd = userIdx;
  const system = template.slice(sysStart, sysEnd).trim();

  // Extract USER block (from after USER\n to end)
  const usrStart = userIdx + 'USER\n'.length;
  const user = template.slice(usrStart).trim();

  return { system, user };
}

/**
 * Validates difficulty progression rules from §3.4 of the spec.
 * Returns array of error strings (empty if valid).
 */
function validateProgression(plan) {
  const errors = [];
  const chapters = plan.chapters;
  if (!chapters || chapters.length === 0) return errors;

  // Rule: chapter difficulty is non-decreasing
  for (let i = 1; i < chapters.length; i++) {
    if (chapters[i].difficulty < chapters[i - 1].difficulty) {
      errors.push(
        `Chapter "${chapters[i].id}" difficulty (${chapters[i].difficulty}) ` +
        `is lower than previous chapter "${chapters[i - 1].id}" difficulty (${chapters[i - 1].difficulty}). ` +
        `Chapter difficulties must be monotonically non-decreasing.`
      );
    }
  }

  // Rule: first chapter difficulty ≤ 2
  if (chapters[0].difficulty > 2) {
    errors.push(
      `First chapter "${chapters[0].id}" difficulty (${chapters[0].difficulty}) must be ≤ 2.`
    );
  }

  // Rule: last chapter difficulty ≥ 3
  if (chapters[chapters.length - 1].difficulty < 3) {
    errors.push(
      `Last chapter "${chapters[chapters.length - 1].id}" difficulty ` +
      `(${chapters[chapters.length - 1].difficulty}) must be ≥ 3.`
    );
  }

  // Per-chapter subchapter checks
  for (const chapter of chapters) {
    const chapDiff = chapter.difficulty;
    const subs = chapter.subchapters;
    if (!subs || subs.length === 0) continue;

    // Rule: subchapter difficulty within ±1 of chapter difficulty
    for (const sub of subs) {
      if (Math.abs(sub.difficulty - chapDiff) > 1) {
        errors.push(
          `Subchapter "${sub.id}" difficulty (${sub.difficulty}) is more than ±1 ` +
          `from chapter "${chapter.id}" difficulty (${chapDiff}).`
        );
      }
    }

    // Rule: first subchapter difficulty ≤ chapter difficulty
    if (subs[0].difficulty > chapDiff) {
      errors.push(
        `First subchapter "${subs[0].id}" difficulty (${subs[0].difficulty}) ` +
        `exceeds chapter "${chapter.id}" difficulty (${chapDiff}). First subchapter must orient at or below chapter level.`
      );
    }

    // Rule: at least one subchapter reaches chapter difficulty
    const hasReaching = subs.some(s => s.difficulty === chapDiff);
    if (!hasReaching) {
      errors.push(
        `No subchapter in chapter "${chapter.id}" reaches the chapter difficulty ` +
        `(${chapDiff}). At least one subchapter must match it.`
      );
    }
  }

  if (plan.challenges && plan.challenges.length > 0) {
    const chapterIds = new Set(chapters.map(ch => ch.id));
    const seenChallengeIds = new Set();

    for (const challenge of plan.challenges) {
      if (!chapterIds.has(challenge.afterChapterId)) {
        errors.push(
          `Challenge "${challenge.id}" points after unknown chapter "${challenge.afterChapterId}".`
        );
      }
      if (seenChallengeIds.has(challenge.id)) {
        errors.push(`Duplicate challenge id "${challenge.id}".`);
      }
      seenChallengeIds.add(challenge.id);
    }
  }

  return errors;
}

function buildChallengeInstructions(includeChallenges) {
  if (!includeChallenges) return '';

  return [
    'CHALLENGE PLANNING:',
    '- Add a top-level `challenges` array. These are coursework checkpoints inserted between chapters.',
    '- Place 2-6 challenges after strategically important chapters using `afterChapterId`; do not place one after every chapter unless the course is long and practice-heavy.',
    '- Model the structure after serious university homework: setup/context, multi-part problems, hints, expected deliverables, and room for proofs, code, analysis, or short essays depending on the topic.',
    '- Do NOT include answers or solution keys. The learner will submit work for model review later.',
    '- Challenge briefs should target learning, not grading: they should diagnose misconceptions, force transfer, and sit near the learner\'s current edge.',
    '- Each challenge item must have: `id` like "challenge-01", `afterChapterId`, `title`, `summary`, `difficulty`, `estimatedMinutes`, `learningObjectives`, `questionBriefs`, and `submissionGuidance`.',
  ].join('\n');
}

/**
 * Lightweight JSON extraction as a safety net.
 * Response-healing handles most cases; this catches any remaining edge cases.
 */
function safeJSONParse(raw) {
  let cleaned = raw.trim();
  // Strip markdown fences if any (healing should have handled this)
  cleaned = cleaned.replace(/^```(?:json)?\s*\n?/i, '');
  cleaned = cleaned.replace(/\n?```\s*$/, '');

  // Try direct parse
  try { return JSON.parse(cleaned); } catch (e) { /* fall through */ }

  // Try to find and extract JSON object boundaries
  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first !== -1 && last > first) {
    return JSON.parse(cleaned.slice(first, last + 1));
  }

  throw new Error(`Cannot extract valid JSON from response`);
}

/**
 * Main planner function.
 *
 * Uses OpenRouter's json_schema structured output + response-healing plugin
 * to get reliably valid JSON on the first attempt.
 */
async function plan(topic, learnerContext, options = {}) {
  const includeChallenges = Boolean(options.includeChallenges);
  const webSearch = Boolean(options.webSearch);
  const model = options.model || 'deepseek/deepseek-v4-pro';
  const maxTokens = options.maxTokens || 32000;
  const timeoutMs = options.timeoutMs;
  const retries = Number.isInteger(options.retries) ? options.retries : 2;
  const webMaxResults = options.webMaxResults || 5;
  const provider = options.provider;
  const template = getPromptTemplate();
  const { system, user } = splitPrompt(template);
  const systemContent = system.replace('{{challengeInstructions}}', buildChallengeInstructions(includeChallenges));

  let baseUser = user.replace('{{topic}}', topic);
  if (learnerContext) {
    baseUser = baseUser.replace('{{learnerContext}}', `LEARNER CONTEXT: ${learnerContext}`);
  } else {
    baseUser = baseUser.replace('{{learnerContext}}', '');
  }

  // Build the json_schema structured output format from our plan schema
  const responseFormat = {
    type: 'json_schema',
    json_schema: {
      name: 'crux_plan',
      strict: true,
      schema: planSchema,
    },
  };

  let messages = [
    { role: 'system', content: systemContent },
    { role: 'user', content: baseUser },
  ];

  const result = await withRetry(async () => {
    const plugins = [{ id: 'response-healing' }];
    if (webSearch) {
      plugins.push({ id: 'web', max_results: webMaxResults });
    }

    const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
    const raw = await chat({
      model,
      messages,
      temperature: 0.6,
      responseFormat,
      plugins,
      maxTokens,
      provider,
      signal,
    });

    // Parse JSON — healing should have fixed most issues
    let obj;
    try {
      obj = safeJSONParse(raw);
    } catch (parseErr) {
      throw new Error(`Planner JSON parse failed despite healing: ${parseErr.message}`);
    }

    // Validate schema (should pass if healing + structured output worked)
    const schemaValid = validateSchema(obj);
    if (!schemaValid) {
      const errors = validateSchema.errors
        .map(e => `${e.instancePath || '(root)'}: ${e.message}`)
        .join('; ');
      throw new Error(`Schema validation failed: ${errors}`);
    }

    // Validate progression rules
    const progErrors = validateProgression(obj);
    if (progErrors.length > 0) {
      throw new Error(`Progression validation failed: ${progErrors.join('; ')}`);
    }

    return obj;
  }, {
    retries,
    backoffBaseMs: 2000,
    onRetry: (err, attempt) => {
      logger.warn(`Planner attempt ${attempt} failed: ${err.message}`);

      const correctionNote = [
        '',
        `[ATTEMPT ${attempt + 1} CORRECTION]`,
        `Previous failure: ${err.message.slice(0, 200)}`,
        'Fix ALL the following:',
        '- Chapter difficulties must be monotonically non-decreasing, starting ≤2, ending ≥3',
        '- Subchapter difficulty within ±1 of chapter difficulty',
        '- First subchapter difficulty ≤ chapter difficulty',
        '- At least one subchapter must reach chapter difficulty',
        '- Include ALL required fields for every chapter and subchapter',
      ].join('\n');

      messages = [
        { role: 'system', content: systemContent },
        { role: 'user', content: baseUser + correctionNote },
      ];
    },
  });

  return result;
}

module.exports = { plan, validateProgression };
