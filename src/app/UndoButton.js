import { useState } from 'react';
import { undoBatch } from './editorStore';

export const plural = (count) => `${count} caption${count === 1 ? '' : 's'}`;

// Undoes one folder-wide change, given as { id, folder }.
export default function UndoButton({ run, count, label, className, onDone }) {
  const [busy, setBusy] = useState(false);

  const undo = async () => {
    if (!window.confirm(`Undo this change to ${plural(count)}? Captions changed since then are kept as they are.`)) {
      return;
    }
    setBusy(true);
    try {
      const { restored, kept, failed } = await undoBatch(run);
      onDone(
        [
          `Undid ${plural(restored)}.`,
          kept.length && `Kept ${kept.length} changed since.`,
          failed.length && `${failed.length} failed (${failed[0].error}).`,
        ]
          .filter(Boolean)
          .join(' ')
      );
    } catch (err) {
      onDone(`Undo failed: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <button type="button" className={className} onClick={undo} disabled={busy}>
      {busy ? 'Undoing...' : label}
    </button>
  );
}
