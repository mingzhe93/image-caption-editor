// Pure text transforms for editing every caption in a folder.

const escapeRegExp = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

// Plain-text search, not a regular expression. Whole-word matching works for any alphabet.
export const replaceText = (text, { find, replace, matchCase, wholeWord }) => {
  if (!find) return text;
  const pattern = wholeWord
    ? `(?<![\\p{L}\\p{N}_])${escapeRegExp(find)}(?![\\p{L}\\p{N}_])`
    : escapeRegExp(find);
  // A function, because a replacement string would treat "$&" and "$1" as special.
  return text.replace(new RegExp(pattern, matchCase ? 'gu' : 'giu'), () => replace);
};

const wordCharacter = /[\p{L}\p{N}_]/u;

const alreadyHas = (text, value, atStart) => {
  if (atStart) return text.startsWith(value) && !wordCharacter.test(text.charAt(value.length));
  return text.endsWith(value) && !wordCharacter.test(text.charAt(text.length - value.length - 1));
};

// Skips captions that already have it, so applying twice is harmless, and blank ones: a caption
// holding only a trigger word would no longer be found by "images without a caption".
export const addText = (text, { value, separator, atStart }) => {
  const trimmed = text.trim();
  if (!value || !trimmed || alreadyHas(trimmed, value, atStart)) return text;
  return atStart ? value + separator + trimmed : trimmed + separator + value;
};

export const planEdits = (captions, transform) =>
  Object.entries(captions)
    .map(([name, before]) => ({ name, before, text: transform(before) }))
    .filter((edit) => edit.text !== edit.before);
