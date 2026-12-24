import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const { CaptionJournal } = createRequire(import.meta.url)('../electron/caption-journal.js');

const setup = (t, captions = {}) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ice-journal-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, 'images');
  const root = path.join(base, 'history');
  fs.mkdirSync(dir);
  const at = (name) => path.join(dir, name);
  for (const [name, text] of Object.entries(captions)) fs.writeFileSync(at(name), text);
  const disk = () => Object.fromEntries(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(at(n), 'utf8')]));
  return { dir, root, at, disk, journal: new CaptionJournal(root), reopen: () => new CaptionJournal(root) };
};

const generated = (batch) => ({ source: 'generated', batch });

test('replaced captions can be recovered, newest first, after a restart', async (t) => {
  const { journal, reopen, at } = setup(t, { 'a.txt': 'one' });
  await journal.write(at('a.txt'), 'two');
  await journal.write(at('a.txt'), 'three', generated('b1'));
  const versions = await reopen().history(at('a.txt'));
  assert.deepEqual(versions.map((v) => [v.text, v.replacedBy]), [['two', 'generated'], ['one', 'user']]);
});

test('undo restores replaced captions and removes ones the batch created', async (t) => {
  const { journal, reopen, dir, at, disk } = setup(t, { 'a.txt': 'mine' });
  await journal.setReviewed(at('a.txt'), true);
  await journal.write(at('a.txt'), 'ai a', generated('b1'));
  await journal.write(at('b.txt'), 'ai b', generated('b1'));
  const restarted = reopen();
  assert.deepEqual({ ...(await restarted.lastBatch(dir)), at: 0 }, { id: 'b1', source: 'generated', at: 0, count: 2 });
  const result = await restarted.undoBatch(dir, 'b1');
  assert.deepEqual(disk(), { 'a.txt': 'mine' });
  assert.deepEqual(result.statuses, { 'a.txt': 'reviewed', 'b.txt': 'missing' });
  assert.equal(await reopen().lastBatch(dir), null);
});

test('undo keeps captions changed since the batch, in or outside the app', async (t) => {
  const { journal, dir, at, disk } = setup(t, { 'a.txt': '1', 'b.txt': '2', 'c.txt': '3' });
  for (const n of ['a', 'b', 'c']) await journal.write(at(`${n}.txt`), `ai ${n}`, generated('b1'));
  await journal.write(at('a.txt'), 'edited in the app');
  fs.writeFileSync(at('b.txt'), 'edited elsewhere');
  const result = await journal.undoBatch(dir, 'b1');
  assert.deepEqual(disk(), { 'a.txt': 'edited in the app', 'b.txt': 'edited elsewhere', 'c.txt': '3' });
  assert.deepEqual(result.kept, ['a.txt', 'b.txt']);
});

test('an undone caption is itself recoverable', async (t) => {
  const { journal, dir, at } = setup(t, { 'a.txt': 'mine' });
  await journal.write(at('a.txt'), 'ai', generated('b1'));
  await journal.undoBatch(dir, 'b1');
  assert.deepEqual((await journal.history(at('a.txt'))).map((v) => v.text), ['ai']);
});

test('only the named batch is undone', async (t) => {
  const { journal, dir, at, disk } = setup(t);
  await journal.write(at('a.txt'), 'first', generated('b1'));
  await journal.write(at('b.txt'), 'second', generated('b2'));
  assert.equal((await journal.lastBatch(dir)).id, 'b2');
  await journal.undoBatch(dir, 'b2');
  assert.deepEqual(disk(), { 'a.txt': 'first' });
  assert.equal((await journal.lastBatch(dir)).id, 'b1');
});

test('generated captions are drafts until reviewed, and edits keep the status', async (t) => {
  const { journal, at } = setup(t);
  const file = at('a.txt');
  assert.equal(await journal.write(file, 'mine'), 'captioned');
  assert.equal(await journal.write(file, 'ai', generated('b1')), 'draft');
  assert.equal(await journal.write(file, 'ai, fixed'), 'draft');
  assert.equal(await journal.setReviewed(file, true), 'reviewed');
  assert.equal(await journal.write(file, 'ai, fixed again'), 'reviewed');
  assert.equal(await journal.setReviewed(file, false), 'captioned');
  assert.equal(await journal.write(file, 'ai 2', generated('b2')), 'draft');
  assert.equal(await journal.write(file, ''), 'missing');
  await assert.rejects(journal.setReviewed(file, true), /no caption/);
});

test('review status lapses when the file is changed outside the app', async (t) => {
  const { journal, reopen, dir, at } = setup(t, { 'a.txt': 'x', 'b.txt': 'y', 'c.txt': 'z' });
  await journal.setReviewed(at('a.txt'), true);
  await journal.setReviewed(at('b.txt'), true);
  fs.writeFileSync(at('b.txt'), 'changed');
  assert.deepEqual(await reopen().statuses(dir, ['a.txt', 'b.txt', 'c.txt']), {
    'a.txt': 'reviewed',
    'b.txt': 'captioned',
    'c.txt': 'captioned',
  });
});

test('a caption is not overwritten when its backup cannot be stored', async (t) => {
  const { journal, root, at, disk } = setup(t, { 'a.txt': 'precious' });
  fs.writeFileSync(root, 'a file where the history folder should be');
  await assert.rejects(journal.write(at('a.txt'), 'ai', generated('b1')), /back up/);
  assert.deepEqual(disk(), { 'a.txt': 'precious' });
});

test('a journal line cut short by a crash does not lose the rest', async (t) => {
  const { journal, reopen, root, dir, at } = setup(t, { 'a.txt': 'one' });
  await journal.write(at('a.txt'), 'two');
  fs.appendFileSync(path.join(root, fs.readdirSync(root)[0]), '{"name":"a.txt","bef');
  const restarted = reopen();
  await restarted.lastBatch(dir);
  await restarted.write(at('a.txt'), 'three');
  assert.deepEqual((await reopen().history(at('a.txt'))).map((v) => v.text), ['two', 'one']);
});

test('bulk edits keep review status, skip changed files and can be undone', async (t) => {
  const { journal, dir, at, disk } = setup(t, { 'a.txt': 'red a', 'b.txt': 'red b', 'c.txt': 'red c' });
  await journal.setReviewed(at('a.txt'), true);
  fs.writeFileSync(at('b.txt'), 'changed after the preview');
  const edits = ['a', 'b', 'c'].map((n) => ({ name: `${n}.txt`, before: `red ${n}`, text: `blue ${n}` }));
  const result = await journal.applyEdits(dir, 'e1', edits);
  assert.deepEqual(result.statuses, { 'a.txt': 'reviewed', 'c.txt': 'captioned' });
  assert.deepEqual(result.kept, ['b.txt']);
  assert.deepEqual({ ...(await journal.lastBatch(dir)), at: 0 }, { id: 'e1', source: 'bulk', at: 0, count: 2 });
  const undone = await journal.undoBatch(dir, 'e1');
  assert.deepEqual(disk(), { 'a.txt': 'red a', 'b.txt': 'changed after the preview', 'c.txt': 'red c' });
  assert.equal(undone.statuses['a.txt'], 'reviewed');
});

test('reading a folder of captions leaves out missing files', async (t) => {
  const { journal, dir } = setup(t, { 'a.txt': 'one' });
  assert.deepEqual(await journal.readAll(dir, ['a.txt', 'nope.txt']), { 'a.txt': 'one' });
});
