import { useEffect, useState, useSyncExternalStore } from 'react';
import { batch, hasJournal, undoBatch } from './editorStore';

const formatDuration = (ms) => {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `about ${minutes} min`;
  return `about ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

const buttonClass =
  'px-3 py-1.5 rounded-lg bg-gray-700 hover:bg-gray-600 border border-gray-600 text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed';
const primaryClass =
  'px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed';

export const useBatch = () => useSyncExternalStore(batch.subscribe, batch.getSnapshot, batch.getSnapshot);

const plural = (count) => `${count} caption${count === 1 ? '' : 's'}`;

function UndoButton({ run, count, label, onDone }) {
  const [busy, setBusy] = useState(false);

  const undo = async () => {
    if (!window.confirm(`Undo ${plural(count)} from this run? Captions changed since then are kept as they are.`)) return;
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
    <button type="button" className={buttonClass} onClick={undo} disabled={busy}>
      {busy ? 'Undoing...' : label}
    </button>
  );
}

function BatchSetup({ items, folder, serverAvailable, onStart, onMessage }) {
  const [overwrite, setOverwrite] = useState(false);
  const [lastRun, setLastRun] = useState(null);

  useEffect(() => {
    if (!hasJournal()) return undefined;
    let active = true;
    window.electronAPI.getLastBatch(folder).then((result) => active && setLastRun(result.batch || null));
    return () => {
      active = false;
    };
  }, [folder]);

  const start = () => {
    if (
      overwrite &&
      !window.confirm(
        `Replace the captions of all ${items.length} images in this folder? ${
          hasJournal() ? 'You can undo this afterwards.' : 'The current captions cannot be recovered.'
        }`
      )
    ) {
      return;
    }
    onStart();
    batch.start(items, { overwrite, run: { id: crypto.randomUUID(), folder } });
  };

  return (
    <>
      <span className="font-semibold">Caption folder</span>
      <label className="flex items-center gap-2 text-sm">
        <input type="radio" name="batch-mode" checked={!overwrite} onChange={() => setOverwrite(false)} />
        Only images without a caption
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input type="radio" name="batch-mode" checked={overwrite} onChange={() => setOverwrite(true)} />
        All {items.length}, replacing existing captions
      </label>
      <div className="ml-auto flex items-center gap-2">
        {lastRun && (
          <UndoButton
            run={{ id: lastRun.id, folder }}
            count={lastRun.count}
            label={`Undo last run (${lastRun.count}, ${new Date(lastRun.at).toLocaleDateString()})`}
            onDone={(message) => {
              onMessage(message);
              onStart();
            }}
          />
        )}
        {!serverAvailable && <span className="text-sm text-amber-300">Start the captioning service first</span>}
        <button type="button" className={primaryClass} onClick={start} disabled={!serverAvailable || !items.length}>
          Start
        </button>
        <button type="button" className={buttonClass} onClick={onStart}>
          Cancel
        </button>
      </div>
    </>
  );
}

function BatchProgress({ job, onMessage }) {
  const { run, status, total, written, skipped, failed, current, averageMs, error } = job;
  const handled = written + skipped.length + failed.length;
  const active = batch.isActive();
  const title = {
    scanning: 'Checking which images need captions...',
    running: `Captioning ${Math.min(handled + 1, total)} of ${total}`,
    pausing: 'Pausing after this image...',
    paused: `Paused at ${handled} of ${total}`,
    stopped: `Stopped at ${handled} of ${total}`,
    done: total ? `Finished ${total} images` : 'Every image already has a caption',
  }[status];
  const problems = [
    ...failed.map((f) => `${f.name}: ${f.error}`),
    ...skipped.map((s) => `${s.name}: skipped, ${s.reason}`),
  ];

  return (
    <>
      <div className="flex-1 min-w-0">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <span className="font-semibold text-base">{title}</span>
          {total > 0 && <span className="text-emerald-300">{written} captioned</span>}
          {skipped.length > 0 && <span className="text-gray-400">{skipped.length} skipped</span>}
          {failed.length > 0 && <span className="text-red-300">{failed.length} failed</span>}
          {status === 'running' && averageMs !== null && (
            <span className="text-gray-400">{formatDuration(averageMs * (total - handled))} left</span>
          )}
          {current && <span className="text-gray-500 truncate">{current}</span>}
        </div>
        {total > 0 && (
          <div className="mt-2 h-1.5 rounded bg-gray-700 overflow-hidden">
            <div className="h-full bg-emerald-500" style={{ width: `${(handled / total) * 100}%` }} />
          </div>
        )}
        {error && <div className="mt-2 text-sm text-amber-300">{error}</div>}
        {problems.length > 0 && (
          <details className="mt-2 text-xs text-gray-400">
            <summary className="cursor-pointer">Skipped and failed images</summary>
            <ul className="mt-1 max-h-32 overflow-y-auto space-y-0.5">
              {problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <div className="flex items-center gap-2">
        {status === 'running' && (
          <button type="button" className={buttonClass} onClick={() => batch.pause()}>
            Pause
          </button>
        )}
        {(status === 'paused' || status === 'pausing') && (
          <button type="button" className={primaryClass} onClick={() => batch.resume()}>
            Resume
          </button>
        )}
        {active && (
          <button type="button" className={buttonClass} onClick={() => batch.stop()}>
            Stop
          </button>
        )}
        {!active && failed.length > 0 && (
          <button type="button" className={primaryClass} onClick={() => batch.retryFailed()}>
            Retry failed
          </button>
        )}
        {!active && written > 0 && run && hasJournal() && (
          <UndoButton
            run={run}
            count={written}
            label="Undo"
            onDone={(message) => {
              onMessage(message);
              batch.dismiss();
            }}
          />
        )}
        {!active && (
          <button type="button" className={buttonClass} onClick={() => batch.dismiss()}>
            Close
          </button>
        )}
      </div>
    </>
  );
}

// `open` shows the setup row; a job in progress is always shown.
export default function BatchPanel({ open, onClose, items, folder, serverAvailable, onMessage }) {
  const job = useBatch();
  if (job.status === 'idle' && !open) return null;
  return (
    <section
      aria-label="Folder captioning"
      className="flex flex-wrap items-center gap-4 bg-gray-800 border border-gray-700 px-4 py-3 rounded-lg shadow-md"
    >
      {job.status === 'idle' ? (
        <BatchSetup
          items={items}
          folder={folder}
          serverAvailable={serverAvailable}
          onStart={onClose}
          onMessage={onMessage}
        />
      ) : (
        <BatchProgress job={job} onMessage={onMessage} />
      )}
    </section>
  );
}
