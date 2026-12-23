'use strict';
// Telegram's legacy Markdown refuses the whole message on one unpaired delimiter, and names such as `last_ok` or
// `feed_pinnacle_cs` carry them.

const WORD = '\\p{L}\\p{N}';
const TOKENS = new RegExp([
  '\\\\.', // already escaped
  '```[\\s\\S]*?```', '`[^`]*`',
  '\\[[^\\]\\n]*\\]\\([^)\\s]*\\)', // [text](url)
  '\\*[^*]+\\*',
  `(?<![${WORD}_])_(?=\\S)([\\s\\S]*?\\S)_(?![${WORD}_])`, // _italic_
  '[_*`\\[]', // a lone delimiter
].join('|'), 'gu');

/** Keeps the formatting that is well formed and escapes every other delimiter. */
function safeMarkdown(text) {
  return String(text).replace(TOKENS, (token, italic) => {
    if (token.length === 1) return `\\${token}`;
    // Italic ends at the first underscore and allows no escape inside: a text with one goes without italic.
    if (italic !== undefined && italic.includes('_')) return safeMarkdown(italic);
    return token;
  });
}

/** The same text without formatting, for the retry after a refused message. */
const plainText = (text) => String(text).replace(/\\([_*`[])/g, '\u0000$1').replace(/(?<!\u0000)[*_`]/g, '')
  .replace(/\u0000/g, '');

module.exports = { safeMarkdown, plainText };
