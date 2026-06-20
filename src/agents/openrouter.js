/**
 * OpenRouter chat completions client.
 *
 * Endpoint: https://openrouter.ai/api/v1/chat/completions
 * API key from process.env.OPENROUTER_API_KEY
 * NEVER logs the Authorization header or the key.
 */

async function chat({ model, messages, temperature, responseFormat, maxTokens, plugins, tools, transforms, provider = { sort: 'throughput' }, signal }) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY environment variable is not set');
  }

  const body = {
    model,
    messages,
    temperature,
  };

  if (responseFormat) {
    body.response_format = responseFormat;
  }

  if (maxTokens) {
    body.max_tokens = maxTokens;
  }

  if (plugins) {
    body.plugins = plugins;
  }

  if (tools) {
    body.tools = tools;
  }

  if (transforms) {
    body.transforms = transforms;
  }

  if (provider) {
    body.provider = provider;
  }

  const headers = {
    'Authorization': `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'HTTP-Referer': 'https://crux.local',
    'X-Title': 'Crux',
  };

  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`OpenRouter ${res.status}: ${text.slice(0, 500)}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;

  if (!content) {
    throw new Error('OpenRouter: empty content in response');
  }

  return content; // string
}

module.exports = { chat };
