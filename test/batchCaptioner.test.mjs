import test from 'node:test';
import assert from 'node:assert/strict';
import { BatchCaptioner } from '../src/app/batchCaptioner.js';
import { CaptionSession } from '../src/app/captionSession.js';
import { parseCompletion, requestCaption } from '../src/app/captionClient.js';

const item = (name) => ({ name, imagePath: `${name}.png`, textPath: name });
const items = (...names) => names.map(item);

// A batch wired to a real CaptionSession over an in-memory disk, as in the app.
const setup = (disk, generate = async (it) => `new ${it.name}`) => {
  const read = async (p) => disk[p] ?? '';
  const session = new CaptionSession({ read, write: async (p, text) => { disk[p] = text; } });
  const calls = [];
  const batch = new BatchCaptioner({
    read,
    generate: (it, signal) => {
      calls.push(it.name);
      return generate(it, signal);
    },
    write: (...args) => session.writeGenerated(...args),
  });
  const until = (status) =>
    new Promise((resolve) => {
      const check = () => batch.getSnapshot().status === status && resolve(unsubscribe());
      const unsubscribe = batch.subscribe(check);
      check();
    });
  return { batch, session, disk, calls, until };
};

test('by default only captions images with a missing or blank caption', async () => {
  const { batch, disk } = setup({ a: 'keep', b: ' \n' });
  await batch.start(items('a', 'b', 'c'));
  assert.deepEqual(disk, { a: 'keep', b: 'new b', c: 'new c' });
  assert.equal(batch.getSnapshot().status, 'done');
  assert.equal(batch.getSnapshot().total, 2);
});

test('overwrite replaces every caption', async () => {
  const { batch, disk } = setup({ a: 'old' });
  await batch.start(items('a', 'b'), { overwrite: true });
  assert.deepEqual(disk, { a: 'new a', b: 'new b' });
});

test('images sharing a caption file are captioned once', async () => {
  const { batch, calls } = setup({});
  await batch.start([item('a'), { ...item('a'), imagePath: 'a.jpg' }], { overwrite: true });
  assert.deepEqual(calls, ['a']);
});

test('pause finishes the current image and resume continues with the next', async () => {
  const { batch, disk, calls, until } = setup({}, async (it) => {
    if (it.name === 'a') batch.pause();
    return `new ${it.name}`;
  });
  batch.start(items('a', 'b'));
  await until('paused');
  assert.deepEqual(disk, { a: 'new a' });
  await batch.resume();
  assert.deepEqual(calls, ['a', 'b']);
  assert.deepEqual(disk, { a: 'new a', b: 'new b' });
});

test('stop cancels the request in progress and writes nothing for it', async () => {
  const { batch, disk } = setup({}, (it, signal) => {
    if (it.name === 'a') return Promise.resolve('new a');
    setTimeout(() => batch.stop(), 5);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  await batch.start(items('a', 'b', 'c'));
  assert.deepEqual(disk, { a: 'new a' });
  assert.equal(batch.getSnapshot().status, 'stopped');
  assert.deepEqual(batch.getSnapshot().failed, []);
});

test('one bad image does not stop the job and can be retried', async () => {
  let broken = true;
  const { batch, disk } = setup({}, async (it) => {
    if (it.name === 'b' && broken) throw new Error('bad image');
    return `new ${it.name}`;
  });
  await batch.start(items('a', 'b', 'c'));
  assert.deepEqual(disk, { a: 'new a', c: 'new c' });
  assert.deepEqual(batch.getSnapshot().failed, [{ name: 'b', error: 'bad image' }]);
  broken = false;
  await batch.retryFailed();
  assert.equal(disk.b, 'new b');
  assert.equal(batch.getSnapshot().written, 3);
  assert.deepEqual(batch.getSnapshot().failed, []);
});

test('pauses when the server is down, then resuming retries the same images', async () => {
  let down = true;
  const { batch, disk, calls } = setup({}, async (it) => {
    if (down) throw new Error('connection refused');
    return `new ${it.name}`;
  });
  await batch.start(items('a', 'b', 'c', 'd', 'e'));
  assert.equal(batch.getSnapshot().status, 'paused');
  assert.match(batch.getSnapshot().error, /connection refused/);
  assert.equal(calls.length, 3);
  down = false;
  await batch.resume();
  assert.deepEqual(Object.keys(disk).sort(), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(batch.getSnapshot().failed, []);
});

for (const overwrite of [false, true]) {
  test(`keeps a caption saved while its replacement was generating (overwrite: ${overwrite})`, async () => {
    const { batch, disk } = setup({}, async (it) => {
      disk[it.name] = 'written by the user';
      return 'generated';
    });
    await batch.start(items('a'), { overwrite });
    assert.equal(disk.a, 'written by the user');
    assert.equal(batch.getSnapshot().skipped.length, 1);
  });
}

test('does not write over unsaved edits in the open image', async () => {
  const { batch, session, disk } = setup({ a: 'old' });
  await session.open('a');
  session.edit('typing');
  await batch.start(items('a'), { overwrite: true });
  assert.equal(disk.a, 'old');
  assert.equal(session.getSnapshot().text, 'typing');
});

test('the open image shows its new caption and is not left dirty', async () => {
  const { batch, session } = setup({ a: '' });
  await session.open('a');
  await batch.start(items('a'));
  assert.equal(session.getSnapshot().text, 'new a');
  assert.equal(session.isDirty(), false);
});

test('only complete, non-empty responses become captions', () => {
  const meta = { ok: true, status: 200, statusText: 'OK', cleanThinking: true };
  const reply = (content, finish_reason = 'stop') => JSON.stringify({ choices: [{ message: { content }, finish_reason }] });
  assert.equal(parseCompletion(reply('<think>hmm</think> A cat. '), meta), 'A cat.');
  assert.throws(() => parseCompletion(reply('A cat sitting on', 'length'), meta), /cut off/);
  assert.throws(() => parseCompletion(reply('<think>hmm</think>'), meta), /empty/);
  assert.throws(() => parseCompletion('<html>Bad gateway</html>', { ...meta, ok: false, status: 502, statusText: '' }), /502/);
  assert.throws(() => parseCompletion('{"error":{"message":"no vision"}}', { ...meta, ok: false, status: 500 }), /no vision/);
});

test('every image in a run, including retries, gets the prompt the run started with', async () => {
  const seen = [];
  const disk = {};
  let failing = true;
  const batch = new BatchCaptioner({
    read: async (p) => disk[p] ?? '',
    generate: async (it, _signal, run) => {
      seen.push(run.prompt);
      if (failing && it.name === 'b') throw new Error('no');
      return 'x';
    },
    write: async (p, text) => { disk[p] = text; return 'written'; },
  });
  await batch.start(items('a', 'b'), { run: { id: '1', folder: 'f', prompt: 'P' } });
  failing = false;
  await batch.retryFailed();
  assert.deepEqual(seen, ['P', 'P', 'P']);
});

test('a cut-off tag list is kept without its last tag; a cut-off sentence is rejected', async (t) => {
  const reply = (content, finish_reason = 'length') => JSON.stringify({ choices: [{ finish_reason, message: { content } }] });
  const parse = (raw, partialOk) => parseCompletion(raw, { ok: true, status: 200, cleanThinking: true, partialOk });
  assert.equal(parse(reply('cat, red hat, outd'), true), 'cat, red hat');
  assert.throws(() => parse(reply('cat, red hat, outd'), false), /cut off/);
  assert.throws(() => parse(reply('<think>a cat, maybe'), true), /cut off/);

  const limits = [];
  const replies = [reply('<think>hmm, a'), reply('<think>hmm</think>cat, hat', 'stop')];
  const originals = { window: globalThis.window, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, originals));
  const config = JSON.stringify({ baseUrl: 'http://x/v1', modelName: 'm', cleanThinking: true });
  globalThis.window = { localStorage: { getItem: () => config } };
  globalThis.fetch = async (_url, { body }) => {
    limits.push(JSON.parse(body).max_tokens);
    return new Response(replies.shift());
  };
  assert.equal(await requestCaption({ style: 'tags', system: 's', user: 'u' }), 'cat, hat');
  assert.deepEqual(limits, [300, 8192]);
});
