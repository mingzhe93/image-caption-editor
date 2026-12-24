const MAX_CONSECUTIVE_FAILURES = 3;
const SCAN_CHUNK = 32;

const IDLE = {
  status: 'idle', // idle | scanning | running | pausing | paused | done | stopped
  total: 0,
  written: 0,
  skipped: [], // { name, reason }
  failed: [], // { name, error }
  current: null,
  averageMs: null,
  error: null, // why the job paused itself
  run: null, // { id, folder, prompt }, fixed for the whole job
};

const isBlank = (text) => !text.trim();

// Captions a list of images one at a time. Items are { name, imagePath, textPath }.
//
// read(textPath) -> string
// generate(item, signal, run) -> string
// write(textPath, caption, expected, runId) -> 'written', or 'changed' if the file is no longer `expected`
export class BatchCaptioner {
  constructor({ read, generate, write, now = () => Date.now() }) {
    Object.assign(this, { read, generate, write, now });
    this.snapshot = IDLE;
    this.listeners = new Set();
    this.queue = [];
    this.failedItems = [];
    this.overwrite = false;
    this.controller = null;
  }

  subscribe = (listener) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  update(patch) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((listener) => listener());
  }

  isActive() {
    return ['scanning', 'running', 'pausing', 'paused'].includes(this.snapshot.status);
  }

  async start(items, { overwrite = false, run = null } = {}) {
    if (this.isActive()) return;
    this.overwrite = overwrite;
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.failedItems = [];
    this.durations = { count: 0, ms: 0 };
    this.update({ ...IDLE, status: 'scanning', run });

    // photo.png and photo.jpg share photo.txt; caption it once.
    const unique = [...new Map(items.map((item) => [item.textPath, item])).values()];
    this.queue = overwrite ? unique : await this.findUncaptioned(unique, signal);
    if (signal.aborted) return;
    this.update({ total: this.queue.length });
    await this.run();
  }

  async findUncaptioned(items, signal) {
    const found = [];
    for (let i = 0; i < items.length && !signal.aborted; i += SCAN_CHUNK) {
      const chunk = items.slice(i, i + SCAN_CHUNK);
      // An unreadable file stays in the queue so that it is reported as a failure, not hidden.
      const needed = await Promise.all(chunk.map((item) => this.read(item.textPath).then(isBlank, () => true)));
      found.push(...chunk.filter((_, n) => needed[n]));
    }
    return found;
  }

  // Lets the current image finish, so no work is thrown away.
  pause() {
    if (this.snapshot.status === 'running') this.update({ status: 'pausing' });
  }

  async resume() {
    if (this.snapshot.status === 'pausing') this.update({ status: 'running' });
    else if (this.snapshot.status === 'paused') await this.run();
  }

  // Abandons the current image. Captions already written stay.
  stop() {
    if (!this.isActive()) return;
    this.controller.abort();
    this.queue = [];
    this.update({ status: 'stopped', current: null, error: null });
  }

  async retryFailed() {
    if (this.isActive() || !this.failedItems.length) return;
    this.controller = new AbortController();
    this.queue = this.failedItems;
    this.failedItems = [];
    this.update({ failed: [] });
    await this.run();
  }

  dismiss() {
    if (!this.isActive()) this.update(IDLE);
  }

  async run() {
    const { signal } = this.controller;
    let consecutiveFailures = 0;
    this.update({ status: 'running', error: null });

    while (this.queue.length) {
      if (this.snapshot.status === 'pausing') {
        this.update({ status: 'paused', current: null });
        return;
      }
      const item = this.queue[0];
      this.update({ current: item.name });
      try {
        await this.process(item, signal);
        consecutiveFailures = 0;
      } catch (err) {
        if (signal.aborted) return;
        consecutiveFailures += 1;
        this.failedItems.push(item);
        this.update({ failed: [...this.snapshot.failed, { name: item.name, error: err?.message || 'Failed' }] });
      }
      if (signal.aborted) return;
      this.queue.shift();

      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && this.queue.length) {
        // Probably the server, not the images. Put them back so that resuming retries them.
        const { error } = this.snapshot.failed.at(-1);
        this.queue.unshift(...this.failedItems.splice(-consecutiveFailures));
        this.update({
          status: 'paused',
          current: null,
          failed: this.snapshot.failed.slice(0, -consecutiveFailures),
          error: `Paused after ${consecutiveFailures} failures in a row: ${error}`,
        });
        return;
      }
    }
    this.update({ status: 'done', current: null });
  }

  async process(item, signal) {
    const before = await this.read(item.textPath);
    if (!this.overwrite && !isBlank(before)) {
      this.skip(item, 'captioned in the meantime');
      return;
    }
    const startedAt = this.now();
    const caption = await this.generate(item, signal, this.snapshot.run);
    signal.throwIfAborted();
    const outcome = await this.write(item.textPath, caption, before, this.snapshot.run?.id);
    this.durations.count += 1;
    this.durations.ms += this.now() - startedAt;
    this.update({ averageMs: this.durations.ms / this.durations.count });
    if (outcome === 'written') this.update({ written: this.snapshot.written + 1 });
    else this.skip(item, 'edited while its caption was being generated');
  }

  skip(item, reason) {
    this.update({ skipped: [...this.snapshot.skipped, { name: item.name, reason }] });
  }
}
