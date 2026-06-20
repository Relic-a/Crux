/**
 * Challenge agent — expands planner challenge briefs into coursework.
 *
 * Calls minimax/minimax-m3 via OpenRouter. The generated coursework is
 * intentionally answer-free; learner submissions are reviewed separately.
 */

const { chat } = require('./openrouter');
const { withRetry } = require('../utils/retry');
const logger = require('../utils/logger');

const challengeSchema = {
  type: 'object',
  required: ['id', 'title', 'intro', 'estimatedMinutes', 'questions', 'submissionChecklist'],
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    intro: { type: 'string' },
    estimatedMinutes: { type: 'number' },
    questions: {
      type: 'array',
      minItems: 2,
      maxItems: 8,
      items: {
        type: 'object',
        required: ['id', 'title', 'prompt', 'hint', 'expectedDeliverable'],
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          prompt: { type: 'string' },
          hint: { type: 'string' },
          expectedDeliverable: { type: 'string' },
        },
      },
    },
    submissionChecklist: {
      type: 'array',
      minItems: 2,
      items: { type: 'string' },
    },
  },
};

function safeJSONParse(raw) {
  let cleaned = raw.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*\n?/i, '');
  cleaned = cleaned.replace(/\n?```\s*$/, '');

  try { return JSON.parse(cleaned); } catch (e) { /* fall through */ }

  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first !== -1 && last > first) {
    return JSON.parse(cleaned.slice(first, last + 1));
  }

  throw new Error('Cannot extract valid JSON from challenge response');
}

function buildMessages(plan, challengeBrief) {
  const priorChapters = plan.chapters
    .filter(ch => ch.id <= challengeBrief.afterChapterId)
    .map(ch => ({
      id: ch.id,
      title: ch.title,
      difficulty: ch.difficulty,
      objectives: ch.learningObjectives,
      subchapters: ch.subchapters.map(sub => ({
        id: sub.id,
        title: sub.title,
        keyConcepts: sub.keyConcepts,
      })),
    }));

  return [
    {
      role: 'system',
      content: [
        'You create rigorous, answer-free coursework that helps learners practice a course.',
        'Use the style of serious university homework: context, multi-part problems, hints, expected deliverables, and checks for reasoning.',
        'Never provide final answers, solution keys, proofs, completed code, or rubrics that reveal the answer.',
        'Questions may ask for math, prose, diagrams, code, experiments, or file submissions when appropriate for the topic.',
        'Return only JSON conforming to the requested schema.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({
        course: {
          title: plan.title,
          description: plan.description,
          targetAudience: plan.targetAudience,
        },
        availablePriorChapters: priorChapters,
        challengeBrief,
      }, null, 2),
    },
  ];
}

async function generateChallenge(plan, challengeBrief) {
  const responseFormat = {
    type: 'json_schema',
    json_schema: {
      name: 'crux_challenge',
      strict: true,
      schema: challengeSchema,
    },
  };

  let messages = buildMessages(plan, challengeBrief);

  return withRetry(async () => {
    const raw = await chat({
      model: 'minimax/minimax-m3',
      messages,
      temperature: 0.55,
      responseFormat,
      plugins: [{ id: 'response-healing' }],
      maxTokens: 12000,
    });

    const challenge = safeJSONParse(raw);
    if (!Array.isArray(challenge.questions) || challenge.questions.length < 2) {
      throw new Error('Challenge must include at least two questions.');
    }
    return challenge;
  }, {
    retries: 2,
    backoffBaseMs: 1200,
    onRetry: (err, attempt) => {
      logger.warn(`Challenge "${challengeBrief.id}" attempt ${attempt} failed: ${err.message}`);
      messages = buildMessages(plan, {
        ...challengeBrief,
        correction: `Previous attempt failed: ${err.message}. Return valid answer-free coursework JSON.`,
      });
    },
  });
}

module.exports = { generateChallenge, challengeSchema };
