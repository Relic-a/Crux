/**
 * Simple logger with API key redaction.
 *
 * Redacts any string matching /sk-or-v1-[A-Za-z0-9]+/ to [REDACTED]
 * in ALL output. Uses console.log/error with ISO timestamp prefix.
 */

const KEY_PATTERN = /sk-or-v1-[A-Za-z0-9]+/g;

function redact(str) {
  if (typeof str !== 'string') return str;
  return str.replace(KEY_PATTERN, '[REDACTED]');
}

function timestamp() {
  return new Date().toISOString();
}

function formatArgs(args) {
  return args.map(arg => {
    if (typeof arg === 'string') return redact(arg);
    if (arg instanceof Error) {
      const copy = new Error(redact(arg.message));
      copy.stack = arg.stack ? redact(arg.stack) : undefined;
      if (arg.status) copy.status = arg.status;
      return copy;
    }
    // For objects, we stringify and redact the JSON representation
    if (typeof arg === 'object' && arg !== null) {
      try {
        return JSON.parse(redact(JSON.stringify(arg)));
      } catch (_) {
        return arg;
      }
    }
    return arg;
  });
}

const logger = {
  info(...args) {
    console.log(`[${timestamp()}] INFO`, ...formatArgs(args));
  },
  warn(...args) {
    console.warn(`[${timestamp()}] WARN`, ...formatArgs(args));
  },
  error(...args) {
    console.error(`[${timestamp()}] ERROR`, ...formatArgs(args));
  },
  success(...args) {
    console.log(`[${timestamp()}] OK`, ...formatArgs(args));
  },
};

module.exports = logger;
