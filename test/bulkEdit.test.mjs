import test from 'node:test';
import assert from 'node:assert/strict';
import { addText, planEdits, replaceText } from '../src/app/bulkEdit.js';

const replace = (text, find, to, options = {}) => replaceText(text, { find, replace: to, ...options });

test('find and replace treats both fields as plain text', () => {
  assert.equal(replace('a (cat) [x] 1.5 a/b c-d', '(cat)', '$& $1'), 'a $& $1 [x] 1.5 a/b c-d');
  assert.equal(replace('1.5 and 1x5', '1.5', '2'), '2 and 1x5');
  for (const find of ['\\', '^', '$', '|', '{1}', '[', 'c-d', 'a/b']) assert.equal(replace(`<${find}>`, find, 'ok'), '<ok>');
  assert.equal(replace('unchanged', '', 'x'), 'unchanged');
});

test('case and whole-word options', () => {
  assert.equal(replace('Cat cat', 'cat', 'dog'), 'dog dog');
  assert.equal(replace('Cat cat', 'cat', 'dog', { matchCase: true }), 'Cat dog');
  assert.equal(replace('cat category bobcat cat_1 cat.', 'cat', 'dog', { wholeWord: true }), 'dog category bobcat cat_1 dog.');
  assert.equal(replace('été étés', 'été', 'hiver', { wholeWord: true }), 'hiver étés');
});

test('adding a trigger word is repeatable and skips blank captions', () => {
  const start = { value: 'sks', separator: ', ', atStart: true };
  const once = addText('a dog', start);
  assert.equal(once, 'sks, a dog');
  assert.equal(addText(once, start), once);
  assert.equal(addText('sksy thing', start), 'sks, sksy thing');
  assert.equal(addText(' \n', start), ' \n');
  assert.equal(addText('a dog\n', { ...start, atStart: false }), 'a dog, sks');
  assert.equal(addText('a dog, sks', { ...start, atStart: false }), 'a dog, sks');
  assert.equal(addText('a dog', { ...start, value: '' }), 'a dog');
});

test('a plan lists only captions that change', () => {
  const plan = planEdits({ 'a.txt': 'red', 'b.txt': 'blue' }, (text) => replace(text, 'red', 'green'));
  assert.deepEqual(plan, [{ name: 'a.txt', before: 'red', text: 'green' }]);
});
