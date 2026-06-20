#!/usr/bin/env node

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { plan } = require('../src/agents/planner');

const topic = 'llm agentic context management';
const learnerContext = [
  'I am working on an AI agentic system like Claude Code, Codex, and OpenCode.',
  'The problem is that their context window fills up a lot.',
  'I am looking to build a context trimming tool that can trim down their context without losing information or accuracy.',
].join(' ');

const models = [
  'z-ai/glm-5.2',
  'qwen/qwen3.7-plus',
  'minimax/minimax-m3',
  'qwen/qwen3.7-max',
  'x-ai/grok-4.3',
  'deepseek/deepseek-v4-pro',
  'xiaomi/mimo-v2.5-pro',
  'moonshotai/kimi-k2.6',
];

function summarize(planObj) {
  const chapters = planObj.chapters || [];
  const subchapterCount = chapters.reduce((sum, chapter) => sum + (chapter.subchapters || []).length, 0);
  return {
    title: planObj.title,
    description: planObj.description,
    estimatedHours: planObj.estimatedHours,
    chapterCount: chapters.length,
    subchapterCount,
    chapterTitles: chapters.map(chapter => chapter.title),
    difficulties: chapters.map(chapter => chapter.difficulty),
  };
}

async function runModel(model) {
  const startedAt = Date.now();
  try {
    const planObj = await plan(topic, learnerContext, {
      model,
      webSearch: true,
      includeChallenges: false,
      webMaxResults: 5,
      maxTokens: 32000,
      retries: 0,
      provider: { sort: 'throughput' },
    });

    return {
      model,
      ok: true,
      elapsedMs: Date.now() - startedAt,
      summary: summarize(planObj),
      plan: planObj,
    };
  } catch (err) {
    return {
      model,
      ok: false,
      elapsedMs: Date.now() - startedAt,
      error: err.message,
      status: err.status,
    };
  }
}

async function main() {
  if (!process.env.OPENROUTER_API_KEY) {
    throw new Error('OPENROUTER_API_KEY is not set');
  }

  const outputDir = path.join(process.cwd(), 'output', 'planner-model-runs');
  fs.mkdirSync(outputDir, { recursive: true });

  console.log(JSON.stringify({
    event: 'web_plugin_check',
    enabled: true,
    plugins: [{ id: 'response-healing' }, { id: 'web', max_results: 5 }],
    provider: { sort: 'throughput' },
  }));

  const results = await Promise.all(models.map(runModel));
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outputFile = path.join(outputDir, `${timestamp}.json`);
  fs.writeFileSync(outputFile, JSON.stringify({ topic, learnerContext, results }, null, 2));

  console.log(JSON.stringify({
    event: 'complete',
    outputFile,
    results: results.map(({ model, ok, elapsedMs, summary, error, status }) => ({
      model,
      ok,
      elapsedMs,
      summary,
      error,
      status,
    })),
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
