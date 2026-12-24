import test from 'node:test';
import assert from 'node:assert/strict';
import { CaptionSession } from '../src/app/captionSession.js';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => ([resolve, reject] = [res, rej]));
  return { promise, resolve, reject };
};

const withFiles = (initial, overrides = {}) => {
  const disk = { ...initial };
  const writes = [];
  const session = new CaptionSession({
    read: async (p) => disk[p] ?? '',
    write: async (p, text) => {
      writes.push([p, text]);
      disk[p] = text;
    },
    ...overrides,
  });
  return { session, disk, writes };
};

test('saving before a caption has loaded writes nothing', async () => {
  const slow = deferred();
  const { session, writes } = withFiles({}, { read: (p) => (p === 'b' ? slow.promise : Promise.resolve('caption a')) });
  await session.open('a');
  const opening = session.open('b');
  assert.deepEqual(await session.save(), { ok: true, written: false });
  slow.resolve('caption b');
  await opening;
  assert.deepEqual(writes, []);
  assert.equal(session.getSnapshot().text, 'caption b');
});

test('a slow read for a previous image is ignored', async () => {
  const slow = deferred();
  const { session } = withFiles({}, { read: (p) => (p === 'a' ? slow.promise : Promise.resolve('caption b')) });
  const first = session.open('a');
  await session.open('b');
  slow.resolve('caption a');
  assert.deepEqual(await first, { stale: true });
  assert.equal(session.getSnapshot().path, 'b');
  assert.equal(session.getSnapshot().text, 'caption b');
});

test('a failed read cannot be edited or saved over', async () => {
  const { session, writes } = withFiles({}, { read: async () => { throw new Error('locked'); } });
  await session.open('a');
  session.edit('oops');
  await session.save();
  assert.equal(session.getSnapshot().state, 'error');
  assert.deepEqual(writes, []);
});

test('a failed save reports the error and keeps the edit', async () => {
  const { session } = withFiles({ a: 'old' }, { write: async () => { throw new Error('disk full'); } });
  await session.open('a');
  session.edit('new');
  assert.deepEqual(await session.save(), { ok: false, written: false, error: 'disk full' });
  assert.equal(session.getSnapshot().text, 'new');
  assert.equal(session.isDirty(), true);
});

test('unchanged captions are not rewritten', async () => {
  const { session, writes } = withFiles({ a: 'same' });
  await session.open('a');
  await session.save();
  assert.deepEqual(writes, []);
});

test('text typed during a save is saved too, in order', async () => {
  const gate = deferred();
  const disk = {};
  const { session } = withFiles({}, {
    write: async (p, text) => {
      if (text === 'one') await gate.promise;
      disk[p] = text;
    },
  });
  await session.open('a');
  session.edit('one');
  const saves = [session.save(), session.save()];
  await Promise.resolve();
  session.edit('two');
  gate.resolve();
  await Promise.all(saves);
  assert.equal(disk.a, 'two');
  assert.equal(session.isDirty(), false);
});

test('a generated caption goes to the image it was requested for', async () => {
  const { session, disk } = withFiles({ a: 'old a', b: 'old b' });
  await session.open('a');
  await session.open('b');
  assert.equal(session.applyGenerated('a', 'generated a'), 'held');
  assert.equal(session.getSnapshot().text, 'old b');
  await session.save();
  assert.deepEqual(disk, { a: 'old a', b: 'old b' });

  assert.equal((await session.open('a')).restoredDraft, true);
  assert.equal(session.getSnapshot().text, 'generated a');
  await session.save();
  assert.deepEqual(disk, { a: 'generated a', b: 'old b' });
});

test('saving generated text is recorded as generated, later edits as the user', async () => {
  const sources = [];
  const { session } = withFiles({}, { write: async (_p, _text, { source }) => sources.push(source) });
  await session.open('a');
  session.applyGenerated('a', 'from the model');
  session.edit('from the model, tweaked');
  await session.save();
  session.edit('rewritten');
  await session.save();
  assert.deepEqual(sources, ['generated', 'user']);
});

test('an earlier version is not applied to a different image', async () => {
  const { session } = withFiles({ a: 'a', b: 'b' });
  await session.open('b');
  session.applyVersion('a', 'old a');
  assert.equal(session.getSnapshot().text, 'b');
});
