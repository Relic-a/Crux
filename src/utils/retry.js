/**
 * Exponential backoff retry utility.
 *
 * Classifies errors by HTTP status:
 *   429, 5xx  → retryable
 *   4xx other → non-retryable (throws immediately)
 *
 * `onRetry` is called with (error, attempt) and can return a modified input
 * object that will be passed to `fn` on the next attempt. This is used by
 * the planner and writer to append focused correction notes.
 */

function jitter(baseMs) {
  // Uniform jitter: ±20%
  const factor = 0.8 + Math.random() * 0.4;
  return Math.floor(baseMs * factor);
}

function isRetryable(err) {
  // Network errors (fetch failures) are retryable
  if (err.name === 'TypeError' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' ||
      err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') {
    return true;
  }
  const status = err.status;
  if (status == null) return true; // unknown errors → retry
  if (status === 429) return true;
  if (status >= 500 && status < 600) return true;
  if (status >= 400 && status < 500) return false; // 4xx other than 429
  return false;
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function withRetry(fn, options = {}) {
  const {
    retries = 3,
    backoffBaseMs = 1500,
    onRetry = null,
  } = options;

  let lastError;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const result = await fn();
      return result;
    } catch (err) {
      lastError = err;

      if (attempt >= retries) break;
      if (!isRetryable(err)) throw err;

      const delay = jitter(backoffBaseMs * Math.pow(2, attempt));

      if (onRetry) {
        try {
          const modifiedInput = await onRetry(err, attempt + 1);
          // If onRetry returns a new fn to use, replace fn for next attempt.
          // We support the pattern where onRetry can be used to rebuild messages.
          if (typeof modifiedInput === 'function') {
            // Store the original fn and use the returned function for next attempt
            const originalFn = fn;
            fn = async () => {
              const rebuiltMessages = modifiedInput(originalFn);
              if (typeof rebuiltMessages === 'function') return rebuiltMessages();
              return rebuiltMessages;
            };
          }
        } catch (_) {
          // onRetry errors should not prevent retry
        }
      }

      await sleep(delay);
    }
  }

  throw lastError;
}

module.exports = { withRetry };
