const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const hash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
// Sources that change many captions under one batch id and can be undone together.
const BATCH_SOURCES = ['generated', 'bulk'];

const isBlank = (text) => !text || !text.trim();

const readOrNull = async (file) => {
  try {
    return await fs.promises.readFile(file, 'utf-8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

// Every caption write goes through here. Before a file changes, its old text is appended to a
// per-folder journal, from which history, batch undo and review status are all derived.
//
// Entry: { name, at, source, batch, before, after, statusBefore, status }
//   source  'user' | 'generated' | 'bulk' | 'undo' | 'review' | 'failed'
//           ('undone' entries have no name and only close a batch)
//   before  previous text, null if the file did not exist, absent if the text did not change
//   after   hash of the text the file holds afterwards; a mismatch means something else edited it
//   status  'missing' | 'captioned' | 'draft' | 'reviewed'
class CaptionJournal {
  constructor(root) {
    this.root = root;
    this.folders = new Map(); // journal file -> loaded state
    this.queue = Promise.resolve();
  }

  // One operation at a time, so nothing changes between reading the old text and replacing it.
  exclusive(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  fileFor(dir) {
    const resolved = path.resolve(dir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    return path.join(this.root, `${path.basename(resolved).slice(0, 60) || 'root'}-${hash(key).slice(0, 12)}.jsonl`);
  }

  async readEntries(file) {
    const raw = (await readOrNull(file)) || '';
    const entries = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // A crash can cut the last line short; the rest is still good.
      }
    }
    return { entries, endsCleanly: !raw || raw.endsWith('\n') };
  }

  async load(dir) {
    const file = this.fileFor(dir);
    if (!this.folders.has(file)) {
      const { entries, endsCleanly } = await this.readEntries(file);
      const folder = { file, latest: new Map(), batches: new Map() };
      entries.forEach((entry) => this.apply(folder, entry));
      if (!endsCleanly) await fs.promises.appendFile(file, '\n');
      this.folders.set(file, folder);
    }
    return this.folders.get(file);
  }

  apply(folder, entry) {
    if (entry.source === 'undone') {
      folder.batches.delete(entry.batch);
      return;
    }
    folder.latest.set(entry.name, { status: entry.status, after: entry.after });
    if (entry.batch && BATCH_SOURCES.includes(entry.source)) {
      const batch = folder.batches.get(entry.batch) || { id: entry.batch, source: entry.source, names: new Set() };
      batch.names.add(entry.name);
      batch.at = entry.at;
      folder.batches.set(entry.batch, batch);
    }
  }

  async append(folder, entry) {
    const full = { at: new Date().toISOString(), ...entry };
    await fs.promises.mkdir(this.root, { recursive: true });
    await fs.promises.appendFile(folder.file, `${JSON.stringify(full)}\n`, 'utf-8');
    this.apply(folder, full);
  }

  statusOf(folder, name, text) {
    if (isBlank(text)) return 'missing';
    const record = folder.latest.get(name);
    return record?.after === hash(text) ? record.status : 'captioned';
  }

  statusAfter(folder, { name, text, source, before }) {
    if (isBlank(text)) return 'missing';
    if (source === 'generated') return 'draft';
    // Fixing a typo neither approves a draft nor withdraws an approval.
    const current = this.statusOf(folder, name, before);
    return current === 'missing' ? 'captioned' : current;
  }

  // Journals first, then writes: if the backup cannot be stored, the caption is left alone.
  async replace(folder, dir, { name, text, source, batch, before, status }) {
    const target = path.join(dir, name);
    const statusBefore = this.statusOf(folder, name, before);
    const after = hash(text ?? '');
    try {
      await this.append(folder, { name, source, batch, before, after, statusBefore, status });
    } catch (error) {
      throw new Error(`Could not back up the current caption (${error.message})`);
    }
    try {
      if (text === null) await fs.promises.rm(target, { force: true });
      else await fs.promises.writeFile(target, text, 'utf-8');
    } catch (error) {
      await this.append(folder, { name, source: 'failed', after: hash(before ?? ''), status: statusBefore }).catch(() => {});
      throw error;
    }
  }

  write(file, text, { source = 'user', batch } = {}) {
    return this.exclusive(async () => {
      const dir = path.dirname(file);
      const name = path.basename(file);
      const folder = await this.load(dir);
      const before = await readOrNull(file);
      const status = this.statusAfter(folder, { name, text, source, before });
      await this.replace(folder, dir, { name, text, source, batch, before, status });
      return status;
    });
  }

  // Text of the given caption files; ones that do not exist are left out.
  async readAll(dir, names) {
    const captions = {};
    const chunk = 64;
    for (let i = 0; i < names.length; i += chunk) {
      const part = names.slice(i, i + chunk);
      const texts = await Promise.all(part.map((name) => readOrNull(path.join(dir, name))));
      part.forEach((name, n) => {
        if (texts[n] !== null) captions[name] = texts[n];
      });
    }
    return captions;
  }

  // Applies { name, before, text } edits as one batch, skipping files that no longer hold `before`.
  applyEdits(dir, id, edits) {
    return this.exclusive(async () => {
      const folder = await this.load(dir);
      const statuses = {};
      const kept = [];
      const failed = [];
      for (const { name, before, text } of edits) {
        try {
          if ((await readOrNull(path.join(dir, name))) !== before) {
            kept.push(name);
            continue;
          }
          const status = this.statusAfter(folder, { name, text, source: 'bulk', before });
          await this.replace(folder, dir, { name, text, source: 'bulk', batch: id, before, status });
          statuses[name] = status;
        } catch (error) {
          failed.push({ name, error: error.message });
        }
      }
      return { statuses, changed: Object.keys(statuses).length, kept, failed };
    });
  }

  setReviewed(file, reviewed) {
    return this.exclusive(async () => {
      const name = path.basename(file);
      const folder = await this.load(path.dirname(file));
      const text = await readOrNull(file);
      if (isBlank(text)) throw new Error('There is no caption to review');
      const status = reviewed ? 'reviewed' : 'captioned';
      await this.append(folder, { name, source: 'review', after: hash(text), status });
      return status;
    });
  }

  // Status per caption file name; `names` are files known to exist in `dir`.
  statuses(dir, names) {
    return this.exclusive(async () => {
      const folder = await this.load(dir);
      const result = {};
      const chunk = 64;
      for (let i = 0; i < names.length; i += chunk) {
        await Promise.all(
          names.slice(i, i + chunk).map(async (name) => {
            // Only captions with a record need reading, which keeps large new folders fast to open.
            if (!folder.latest.has(name)) {
              result[name] = 'captioned';
              return;
            }
            const text = await readOrNull(path.join(dir, name)).catch(() => undefined);
            result[name] = text === undefined ? 'captioned' : this.statusOf(folder, name, text);
          })
        );
      }
      return result;
    });
  }

  // Earlier versions of one caption, newest first, without repeats or the current text.
  history(file) {
    return this.exclusive(async () => {
      const name = path.basename(file);
      const { entries } = await this.readEntries(this.fileFor(path.dirname(file)));
      const seen = new Set([await readOrNull(file)]);
      return entries
        .filter((entry) => entry.name === name && !isBlank(entry.before))
        .reverse()
        .filter(({ before }) => !seen.has(before) && seen.add(before))
        .map(({ before, at, source, statusBefore }) => ({
          text: before,
          replacedAt: at,
          replacedBy: source,
          status: statusBefore,
        }));
    });
  }

  // The most recent batch that has not been undone, or null.
  lastBatch(dir) {
    return this.exclusive(async () => {
      const { batches } = await this.load(dir);
      const last = [...batches.values()].sort((a, b) => a.at.localeCompare(b.at)).at(-1);
      return last ? { id: last.id, source: last.source, at: last.at, count: last.names.size } : null;
    });
  }

  // Puts back what a batch replaced, leaving alone any caption that has changed since.
  undoBatch(dir, id) {
    return this.exclusive(async () => {
      const folder = await this.load(dir);
      const { entries } = await this.readEntries(folder.file);
      const written = entries.filter((entry) => entry.batch === id && BATCH_SOURCES.includes(entry.source));
      const statuses = {};
      const kept = [];
      const failed = [];
      for (const entry of written) {
        const { name } = entry;
        try {
          const current = await readOrNull(path.join(dir, name));
          if (current === null || hash(current) !== entry.after) {
            kept.push(name);
            continue;
          }
          await this.replace(folder, dir, {
            name,
            text: entry.before,
            source: 'undo',
            batch: id,
            before: current,
            status: entry.statusBefore,
          });
          statuses[name] = entry.statusBefore;
        } catch (error) {
          failed.push({ name, error: error.message });
        }
      }
      // Only when nothing failed, so that a partly failed undo is still offered again.
      if (!failed.length) await this.append(folder, { source: 'undone', batch: id });
      return { statuses, restored: Object.keys(statuses).length, kept, failed };
    });
  }
}

module.exports = { CaptionJournal };
