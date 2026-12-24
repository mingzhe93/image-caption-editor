// Owns the caption being edited. The text always travels with the path it was loaded from,
// so a slow read, a slow LLM response or a folder change cannot redirect it to another file.
//
// `generated` marks unsaved text that came from a model, so that saving it records a draft.
//
// Document states: 'loading' and 'error' are never saved; only 'ready' text can be written.
export class CaptionSession {
  constructor({ read, write }) {
    this.read = read;
    this.write = write;
    this.doc = null;
    this.openTicket = 0;
    this.drafts = new Map(); // generated captions that arrived while another image was open
    this.saveQueue = Promise.resolve();
    this.listeners = new Set();
  }

  subscribe = (listener) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.doc;

  setDoc(doc) {
    this.doc = doc;
    this.listeners.forEach((listener) => listener());
  }

  isDirty() {
    return this.doc?.state === 'ready' && this.doc.text !== this.doc.savedText;
  }

  close() {
    this.openTicket += 1;
    this.setDoc(null);
  }

  async open(path) {
    const ticket = ++this.openTicket;
    this.setDoc({ path, text: '', savedText: '', state: 'loading', error: null });
    try {
      const content = await this.read(path);
      if (ticket !== this.openTicket) return { stale: true };
      const draft = this.drafts.get(path);
      this.drafts.delete(path);
      this.setDoc({ path, text: draft ?? content, savedText: content, state: 'ready', error: null, generated: draft !== undefined });
      return { ok: true, restoredDraft: draft !== undefined };
    } catch (err) {
      if (ticket !== this.openTicket) return { stale: true };
      const error = err?.message || 'Failed to read caption';
      this.setDoc({ path, text: '', savedText: '', state: 'error', error });
      return { ok: false, error };
    }
  }

  edit(text) {
    if (this.doc?.state !== 'ready') return;
    this.setDoc({ ...this.doc, text, generated: this.doc.generated && text !== this.doc.savedText });
  }

  // Loads an earlier version as an unsaved edit, if its image is still the open one.
  applyVersion(path, text) {
    if (this.doc?.path === path) this.edit(text);
  }

  // Returns 'applied' if the image is still open, or 'held' until it is next opened.
  applyGenerated(path, text) {
    if (this.doc?.path === path && this.doc.state === 'ready') {
      this.setDoc({ ...this.doc, text, generated: true });
      return 'applied';
    }
    this.drafts.set(path, text);
    return 'held';
  }

  // Saves are queued so two writes to the same file never overlap.
  save() {
    const result = this.saveQueue.then(() => this.flush());
    this.saveQueue = result;
    return result;
  }

  // Writes a batch-generated caption straight to disk, unless the file no longer holds `expected`
  // or the user has unsaved work on it. Returns 'written' or 'changed'.
  writeGenerated(path, text, expected, batch) {
    const result = this.saveQueue.then(async () => {
      const isOpen = () => this.doc?.path === path;
      if ((isOpen() && this.isDirty()) || this.drafts.has(path)) return 'changed';
      if ((await this.read(path)) !== expected) return 'changed';
      if (isOpen() && this.isDirty()) return 'changed';
      await this.write(path, text, { source: 'generated', batch });
      if (isOpen()) {
        if (this.isDirty()) {
          this.setDoc({ ...this.doc, savedText: text }); // typed during the write: keep their text
        } else {
          this.openTicket += 1; // a read still in flight would bring back the old caption
          this.setDoc({ path, text, savedText: text, state: 'ready', error: null });
        }
      }
      return 'written';
    });
    this.saveQueue = result.catch(() => {});
    return result;
  }

  async flush() {
    let written = false;
    // Loop: the user may keep typing while a write is in flight.
    while (this.isDirty()) {
      const { path, text, generated } = this.doc;
      try {
        await this.write(path, text, { source: generated ? 'generated' : 'user' });
      } catch (err) {
        return { ok: false, written, error: err?.message || 'Failed to write caption' };
      }
      written = true;
      if (this.doc?.path !== path) break;
      this.setDoc({ ...this.doc, savedText: text, generated: false });
    }
    return { ok: true, written };
  }
}
