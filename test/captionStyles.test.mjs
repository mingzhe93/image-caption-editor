import test from 'node:test';
import assert from 'node:assert/strict';
import { captionStyles, promptFor, resolveStyle, tidyCaption, tidyTags } from '../src/app/captionStyles.js';
import { defaultSystemPrompt } from '../src/app/captioner/defaultPrompt.js';

test('natural language is the default, and an existing custom prompt is kept', () => {
  assert.equal(resolveStyle(null, undefined), 'natural');
  assert.equal(resolveStyle(null, defaultSystemPrompt), 'natural');
  assert.equal(resolveStyle(null, '  '), 'natural');
  assert.equal(resolveStyle(null, 'my prompt'), 'custom');
  assert.equal(resolveStyle('tags', 'my prompt'), 'tags');
  assert.equal(resolveStyle('toString', undefined), 'natural');
});

test('every style has a complete prompt', () => {
  for (const style of Object.keys(captionStyles)) {
    const prompt = promptFor(style, '');
    assert.ok(prompt.system && prompt.user, style);
    assert.equal(prompt.style, style);
  }
  assert.equal(promptFor('custom', 'mine').system, 'mine');
});

test('tags are tidied, other captions are left alone', () => {
  assert.equal(tidyTags('Tags: cat, red hat,\n- Cat\n2. outdoors, 1girl, 3.5mm film.'), 'cat, red hat, outdoors, 1girl, 3.5mm film');
  assert.equal(tidyCaption('A cat, a cat.', 'natural'), 'A cat, a cat.');
  assert.equal(tidyTags(Array.from({ length: 50 }, (_, i) => `tag ${i}`).join(', ')).split(', ').length, 30);
});

test('filler openers are dropped, except from custom prompts', () => {
  assert.equal(tidyCaption('The image depicts a red square. The image is flat.', 'natural'), 'A red square. The image is flat.');
  assert.equal(tidyCaption('This image is a photo of a dog.', 'short'), 'A photo of a dog.');
  assert.equal(tidyCaption('The image is blurry.', 'natural'), 'The image is blurry.');
  assert.equal(tidyCaption('The image depicts a cat.', 'custom'), 'The image depicts a cat.');
});
