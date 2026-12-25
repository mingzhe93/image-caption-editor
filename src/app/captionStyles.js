import { defaultSystemPrompt } from './captioner/defaultPrompt.js';

const system =
  'You write captions for an image training dataset. Reply with the caption only: no introduction, headings, labels, markdown, opinions or warnings. Describe only what is visible, plainly and accurately. Do not guess names, or anything you cannot see.';

// Otherwise nearly every caption starts with "The image depicts", and a model trained on them learns it.
const startDirectly =
  'Name the subject in the first words, as in "A woman in a red coat stands..." or "Snowy mountains rise...". Never write "the image" or "this image".';

// The instructions are in the user message because caption-tuned models often ignore the system prompt.
export const captionStyles = {
  natural: {
    label: 'Detailed',
    hint: 'A full paragraph, for models with an LLM text encoder',
    system,
    // Asking about text in every image makes small models report "no text", or invent some.
    user: `Describe this whole image in one detailed paragraph of plain English sentences. Start with the main subject and what it is doing. Then cover its appearance, clothing, colours and materials, where things are placed, the background, the lighting, the camera angle and framing, and the medium or style. ${startDirectly} Quote words only if they are printed in the image; otherwise say nothing about text.`,
  },
  short: {
    label: 'Short',
    hint: 'One sentence',
    system,
    user: `Describe this image in one plain English sentence of at most 25 words: the main subject, what it is doing, the setting and the medium or style. ${startDirectly}`,
  },
  tags: {
    label: 'Tags',
    hint: 'Comma-separated, for models trained on tags',
    system,
    user: 'List tags for this image: 15 to 30 short lowercase tags of one to three words, separated by commas, on one line. Start with the subject, then appearance, clothing, action, objects, setting, lighting, framing and style. Do not repeat a tag.',
  },
  custom: { label: 'Custom', hint: 'The prompt from Advanced settings' },
};

const STYLE_KEY = 'captionStyle';
const CONFIG_KEY = 'captionerAdvanced';

const readConfig = () => {
  try {
    return JSON.parse(window.localStorage.getItem(CONFIG_KEY) || '{}') || {};
  } catch {
    return {};
  }
};

export const isCustomPrompt = (prompt) => !!prompt?.trim() && prompt !== defaultSystemPrompt;

// Someone who wrote their own prompt before styles existed keeps using it.
export const resolveStyle = (saved, systemPrompt) => {
  if (Object.hasOwn(captionStyles, saved ?? '')) return saved;
  return isCustomPrompt(systemPrompt) ? 'custom' : 'natural';
};

export const promptFor = (style, systemPrompt) =>
  style === 'custom'
    ? { style, system: systemPrompt?.trim() ? systemPrompt : defaultSystemPrompt, user: 'Describe this image in detail.' }
    : { style, system: captionStyles[style].system, user: captionStyles[style].user };

const listeners = new Set();
export const styleStore = {
  subscribe: (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot: () => resolveStyle(window.localStorage.getItem(STYLE_KEY), readConfig().systemPrompt),
  getServerSnapshot: () => 'natural',
  set: (style) => {
    window.localStorage.setItem(STYLE_KEY, style);
    listeners.forEach((listener) => listener());
  },
};

export const currentPrompt = () => promptFor(styleStore.getSnapshot(), readConfig().systemPrompt);

const MAX_TAGS = 30;

// Small models add bullets, put tags on separate lines, or repeat them until they are cut off.
export const tidyTags = (text) => {
  const seen = new Set();
  return text
    .replace(/^\s*tags\s*:/i, '')
    .split(/[,\n]/)
    .map((tag) => tag.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim().replace(/\.$/, ''))
    .filter((tag) => {
      const key = tag.toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_TAGS)
    .join(', ');
};

const dropOpener = (text) =>
  text.replace(
    /^(?:the|this) image (?:(?:shows|depicts|features|displays|presents|portrays|captures)|is(?= an? ))\s+(\S)/i,
    (_match, first) => first.toUpperCase()
  );

export const tidyCaption = (text, style) => {
  if (style === 'tags') return tidyTags(text);
  return style === 'custom' ? text : dropOpener(text);
};
