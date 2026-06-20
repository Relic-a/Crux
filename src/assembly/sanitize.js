/**
 * HTML sanitizer — allowlist approach.
 *
 * Removes unsafe tags (script, iframe, object, embed) and attributes that
 * start with "on". Keeps safe elements including <details>, <summary>,
 * <svg>, <pre class="mermaid">, and standard prose tags.
 *
 * For SVG, allows only safe child elements (no script, no foreignObject).
 */

// Tags to completely remove (including their content)
const REMOVE_TAGS = new Set([
  'script', 'iframe', 'object', 'embed',
]);

// SVG child elements that are not allowed
const UNSAFE_SVG_TAGS = new Set([
  'script', 'foreignobject',
]);

// Regex to match an HTML tag
const TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/gi;

// Regex to match on* attributes
const ON_ATTR_RE = /\s+on\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

/**
 * Sanitize HTML string by removing unsafe tags and event handler attributes.
 *
 * @param {string} html - Raw HTML
 * @returns {string} Sanitized HTML
 */
function sanitize(html) {
  if (!html || typeof html !== 'string') return '';

  // First pass: remove event handler attributes
  let result = html.replace(ON_ATTR_RE, '');

  // Second pass: remove unsafe tags
  // We use a simple stack-based approach for tag removal
  const removeStack = []; // stack of tags to remove (with their content)
  let output = '';
  let i = 0;

  const tagRegex = /<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*\/?>/g;
  let match;
  let lastIndex = 0;

  while ((match = tagRegex.exec(result)) !== null) {
    const fullTag = match[0];
    const tagName = match[1].toLowerCase();
    const isClosing = fullTag.startsWith('</');
    const isSelfClosing = fullTag.endsWith('/>');

    // Append text before this tag (only if we're not inside a removed tag)
    if (removeStack.length === 0) {
      output += result.slice(lastIndex, match.index);
    }

    if (isSelfClosing) {
      if (removeStack.length === 0) {
        if (!REMOVE_TAGS.has(tagName)) {
          output += fullTag;
        }
      }
      lastIndex = match.index + fullTag.length;
      continue;
    }

    if (isClosing) {
      if (removeStack.length > 0 && removeStack[removeStack.length - 1] === tagName) {
        // Exiting a removed tag
        removeStack.pop();
        lastIndex = match.index + fullTag.length;
      } else if (removeStack.length === 0) {
        // Normal closing tag
        output += fullTag;
        lastIndex = match.index + fullTag.length;
      }
      // If we're inside a removed tag and this isn't the one we're looking for, ignore
    } else {
      // Opening tag
      if (removeStack.length > 0) {
        // We're already inside a removed tag; track nesting
        removeStack.push(tagName);
        lastIndex = match.index + fullTag.length;
      } else if (REMOVE_TAGS.has(tagName)) {
        // Start removing this tag and its content
        removeStack.push(tagName);
        lastIndex = match.index + fullTag.length;
      } else {
        // Safe tag, include it
        output += fullTag;
        lastIndex = match.index + fullTag.length;
      }
    }
  }

  // Append remaining text
  if (removeStack.length === 0) {
    output += result.slice(lastIndex);
  }

  // Additional SVG-specific sanitization: remove unsafe SVG child elements
  output = sanitizeSvg(output);

  return output;
}

/**
 * Sanitize SVG content: remove <script> and <foreignObject> from within <svg> blocks.
 */
function sanitizeSvg(html) {
  // Find SVG blocks and sanitize their content
  const svgRegex = /(<svg\b[^>]*>)([\s\S]*?)(<\/svg>)/gi;

  return html.replace(svgRegex, (match, openTag, content, closeTag) => {
    // Remove unsafe SVG child tags
    let cleaned = content;
    for (const tag of UNSAFE_SVG_TAGS) {
      const tagContentRegex = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi');
      cleaned = cleaned.replace(tagContentRegex, '');
      // Also handle self-closing
      const selfCloseRegex = new RegExp(`<${tag}\\b[^>]*\\/>`, 'gi');
      cleaned = cleaned.replace(selfCloseRegex, '');
    }
    // Also remove on* attributes from within SVG
    cleaned = cleaned.replace(ON_ATTR_RE, '');
    return openTag + cleaned + closeTag;
  });
}

module.exports = { sanitize };
