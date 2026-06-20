/**
 * Challenge reviewer — evaluates learner submissions without revealing a key.
 *
 * Uses qwen/qwen3.7-plus via OpenRouter. Text/code files are read into the
 * prompt. Images are sent as image_url content parts because the model supports
 * image inputs through OpenRouter.
 */

const { chat } = require('./openrouter');

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.js', '.jsx', '.ts', '.tsx', '.py', '.java',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.go', '.rs', '.rb', '.php',
  '.html', '.css', '.json', '.yaml', '.yml', '.toml', '.csv', '.sql', '.sh',
  '.r', '.jl', '.scala', '.kt', '.swift', '.tex',
]);

const IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

function isLikelyText(file) {
  const lower = file.filename.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot) : '';
  return file.mimeType.startsWith('text/') || TEXT_EXTENSIONS.has(ext);
}

function buildSubmissionText(text, files) {
  const sections = [];
  if (text && text.trim()) {
    sections.push(`Learner text submission:\n${text.trim()}`);
  }

  for (const file of files) {
    if (isLikelyText(file)) {
      const body = file.buffer.toString('utf8').slice(0, 60000);
      sections.push([
        `File: ${file.filename}`,
        `MIME: ${file.mimeType || 'application/octet-stream'}`,
        '```',
        body,
        '```',
      ].join('\n'));
    } else if (!IMAGE_MIME_TYPES.has(file.mimeType)) {
      sections.push([
        `File: ${file.filename}`,
        `MIME: ${file.mimeType || 'application/octet-stream'}`,
        `Binary file omitted from text prompt (${file.buffer.length} bytes).`,
      ].join('\n'));
    }
  }

  return sections.join('\n\n');
}

function buildUserContent({ course, challenge, text, files }) {
  const promptText = [
    'Review this learner submission for a challenge.',
    'Give targeted feedback that helps the learner improve.',
    'Do not provide a full solution or answer key. If the work is incomplete, ask precise next-step questions.',
    'Evaluate correctness, reasoning quality, missing cases, and presentation.',
    '',
    `Course: ${course.title}`,
    `Challenge: ${challenge.title}`,
    '',
    'Challenge prompt:',
    JSON.stringify(challenge, null, 2),
    '',
    buildSubmissionText(text, files) || 'No text submission was provided.',
  ].join('\n');

  const content = [{ type: 'text', text: promptText }];
  for (const file of files) {
    if (IMAGE_MIME_TYPES.has(file.mimeType)) {
      content.push({
        type: 'image_url',
        image_url: {
          url: `data:${file.mimeType};base64,${file.buffer.toString('base64')}`,
        },
      });
    }
  }
  return content;
}

async function reviewSubmission({ course, challenge, text = '', files = [] }) {
  const messages = [
    {
      role: 'system',
      content: [
        'You are a rigorous but helpful course assistant.',
        'Verify learner work against the challenge prompt.',
        'Do not reveal complete final answers, complete code, or hidden solution keys.',
        'Return concise markdown with sections: Verdict, What is working, Issues to fix, Next steps.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: buildUserContent({ course, challenge, text, files }),
    },
  ];

  return chat({
    model: 'qwen/qwen3.7-plus',
    messages,
    temperature: 0.25,
    maxTokens: 6000,
  });
}

module.exports = { reviewSubmission };
