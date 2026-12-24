import { BatchCaptioner } from './batchCaptioner.js';
import { captionImage } from './captionClient';
import { CaptionSession } from './captionSession';

const readCaptionFile = async (path) => {
  const data = window.electronAPI
    ? await window.electronAPI.readCaption(path)
    : await (await fetch(`/api/caption?path=${encodeURIComponent(path)}`)).json();
  if (data.error) throw new Error(data.error);
  return data.content || '';
};

// Review status of each caption file: 'missing' | 'captioned' | 'draft' | 'reviewed'.
class StatusStore {
  statuses = {};
  listeners = new Set();
  subscribe = (listener) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getSnapshot = () => this.statuses;
  replace(statuses) {
    this.statuses = statuses;
    this.listeners.forEach((listener) => listener());
  }
  merge(changes) {
    this.replace({ ...this.statuses, ...changes });
  }
}

export const captionStatuses = new StatusStore();

const writeCaptionFile = async (path, content, { source, batch: batchId } = {}) => {
  const data = window.electronAPI
    ? await window.electronAPI.saveCaption({ path, content, source, batch: batchId })
    : await (
        await fetch('/api/caption', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path, content }),
        })
      ).json();
  if (!data.success) throw new Error(data.error || 'Failed to write file');
  captionStatuses.merge({ [path]: data.status || (content.trim() ? 'captioned' : 'missing') });
};

// Module-level on purpose: a batch must keep running while the user is on the captioner page,
// for example to restart the server. This only holds for client-side navigation, not reloads.
export const session = new CaptionSession({ read: readCaptionFile, write: writeCaptionFile });

export const batch = new BatchCaptioner({
  read: readCaptionFile,
  generate: (item, signal) => captionImage(item.imagePath, signal),
  write: (path, text, expected, runId) => session.writeGenerated(path, text, expected, runId),
});

// History, undo and review status live in the desktop app's data folder.
export const hasJournal = () => typeof window !== 'undefined' && !!window.electronAPI?.undoBatch;

export const setReviewed = async (path, reviewed) => {
  const result = await window.electronAPI.setReviewed({ path, reviewed });
  if (result.error) throw new Error(result.error);
  captionStatuses.merge({ [path]: result.status });
};

export const undoBatch = async ({ id, folder }) => {
  // Save first: an open edit then counts as changed since the batch, and is kept.
  const saved = await session.save();
  if (!saved.ok) throw new Error(saved.error);
  const result = await window.electronAPI.undoBatch({ id, folder });
  if (result.error) throw new Error(result.error);
  captionStatuses.merge(
    Object.fromEntries(Object.entries(result.statuses).map(([name, status]) => [`${folder}/${name}`, status]))
  );
  const open = session.getSnapshot();
  if (open && !session.isDirty()) await session.open(open.path);
  return result;
};

// Last line of defence for closing or reloading; Electron shows its own dialog in main.js.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if (session.isDirty() || batch.isActive()) e.preventDefault();
  });
}
