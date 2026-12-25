import { useEffect, useMemo, useRef, useState } from 'react';
import { addText, planEdits, replaceText } from './bulkEdit';
import { applyEdits, readFolderCaptions } from './editorStore';
import UndoButton, { plural } from './UndoButton';

const PREVIEW_LIMIT = 50;
const buttonClass =
  'px-4 py-2 rounded-lg bg-gray-700 hover:bg-gray-600 border border-gray-600 font-semibold disabled:opacity-50 disabled:cursor-not-allowed';
const inputClass =
  'w-full mt-1 px-3 py-2 rounded bg-gray-900 border border-gray-700 focus:outline-none focus:border-blue-500';

function Field({ label, value, onChange, ...props }) {
  return (
    <label className="block text-sm text-gray-300">
      {label}
      <input type="text" className={inputClass} value={value} onChange={(e) => onChange(e.target.value)} {...props} />
    </label>
  );
}

function Option({ label, ...props }) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input {...props} />
      {label}
    </label>
  );
}

// Mount it to open it. Edits every caption in `folder`, whatever filter is active.
export default function BulkEditDialog({ folder, names, onMessage, onClose }) {
  const dialogRef = useRef(null);
  const [captions, setCaptions] = useState(null);
  const [lastRun, setLastRun] = useState(null);
  const [error, setError] = useState('');
  const [applying, setApplying] = useState(false);
  const [mode, setMode] = useState('replace');
  const [find, setFind] = useState('');
  const [replace, setReplace] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [value, setValue] = useState('');
  const [separator, setSeparator] = useState(', ');
  const [atStart, setAtStart] = useState(true);

  useEffect(() => {
    dialogRef.current.showModal();
  }, []);

  useEffect(() => {
    let active = true;
    Promise.all([readFolderCaptions(folder, names), window.electronAPI.getLastBatch(folder)])
      .then(([loaded, last]) => {
        if (!active) return;
        setCaptions(loaded);
        setLastRun(last.batch || null);
      })
      .catch((err) => active && setError(err.message));
    return () => {
      active = false;
    };
  }, [folder, names]);

  const edits = useMemo(() => {
    if (!captions) return [];
    return planEdits(captions, (text) =>
      mode === 'replace'
        ? replaceText(text, { find, replace, matchCase, wholeWord })
        : addText(text, { value: value.trim(), separator, atStart })
    );
  }, [captions, mode, find, replace, matchCase, wholeWord, value, separator, atStart]);

  const emptied = edits.filter((edit) => !edit.text.trim()).length;

  const finish = (message) => {
    onMessage(message);
    dialogRef.current.close();
  };

  const apply = async () => {
    if (!edits.length || applying) return;
    setApplying(true);
    try {
      const { changed, kept, failed } = await applyEdits(folder, edits);
      finish(
        [
          `Changed ${plural(changed)}.`,
          kept.length && `Skipped ${kept.length} that changed after the preview.`,
          failed.length && `${failed.length} failed (${failed[0].error}).`,
        ]
          .filter(Boolean)
          .join(' ')
      );
    } catch (err) {
      setError(err.message);
      setApplying(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-labelledby="bulk-title"
      className="m-auto w-[760px] max-w-[90vw] max-h-[85vh] rounded-lg border border-gray-700 bg-gray-800 text-gray-100 p-6 shadow-xl backdrop:bg-black/50"
    >
      {/* Enter must not apply: with "Replace with" still empty it would delete every match. */}
      <form onSubmit={(e) => e.preventDefault()} className="space-y-4">
        <h2 id="bulk-title" className="text-xl font-bold">
          Edit all captions in this folder
        </h2>
        <div className="flex gap-6">
          <Option
            type="radio"
            name="bulk-mode"
            label="Find and replace"
            checked={mode === 'replace'}
            onChange={() => setMode('replace')}
          />
          <Option
            type="radio"
            name="bulk-mode"
            label="Add a trigger word or other text"
            checked={mode === 'add'}
            onChange={() => setMode('add')}
          />
        </div>

        {mode === 'replace' ? (
          <>
            <div className="grid grid-cols-2 gap-4">
              <Field label="Find" value={find} onChange={setFind} autoFocus />
              <Field label="Replace with" value={replace} onChange={setReplace} placeholder="Leave empty to delete" />
            </div>
            <div className="flex gap-6">
              <Option
                type="checkbox"
                label="Match case"
                checked={matchCase}
                onChange={(e) => setMatchCase(e.target.checked)}
              />
              <Option
                type="checkbox"
                label="Whole words only"
                checked={wholeWord}
                onChange={(e) => setWholeWord(e.target.checked)}
              />
            </div>
          </>
        ) : (
          <>
            <div className="grid grid-cols-[1fr_8rem] gap-4">
              <Field label="Text to add" value={value} onChange={setValue} autoFocus />
              <Field label="Separator" value={separator} onChange={setSeparator} />
            </div>
            <div className="flex gap-6">
              <Option
                type="radio"
                name="bulk-position"
                label="At the start"
                checked={atStart}
                onChange={() => setAtStart(true)}
              />
              <Option
                type="radio"
                name="bulk-position"
                label="At the end"
                checked={!atStart}
                onChange={() => setAtStart(false)}
              />
            </div>
            <p className="text-xs text-gray-400">Empty captions and captions that already have this text are skipped.</p>
          </>
        )}

        <div className="text-sm" aria-live="polite">
          {error && <span className="text-red-300">{error}</span>}
          {!error && !captions && <span className="text-gray-400">Reading captions...</span>}
          {!error && captions && (
            <span>
              Changes {edits.length} of {plural(Object.keys(captions).length)}.
              {emptied > 0 && <span className="text-amber-300"> {emptied} would become empty.</span>}
              {edits.length > PREVIEW_LIMIT && ` Showing the first ${PREVIEW_LIMIT}.`}
            </span>
          )}
        </div>
        {edits.length > 0 && (
          <ul className="max-h-64 overflow-y-auto space-y-2 rounded border border-gray-700 bg-gray-900 p-3 text-sm">
            {edits.slice(0, PREVIEW_LIMIT).map((edit) => (
              <li key={edit.name}>
                <div className="text-xs text-gray-400">{edit.name}</div>
                <div className="text-red-300 whitespace-pre-wrap break-words">{edit.before}</div>
                <div className="text-emerald-300 whitespace-pre-wrap break-words">{edit.text || '(empty)'}</div>
              </li>
            ))}
          </ul>
        )}

        <div className="flex items-center justify-end gap-2">
          {lastRun && (
            <div className="mr-auto">
              <UndoButton
                run={{ id: lastRun.id, folder }}
                count={lastRun.count}
                label={`Undo last ${lastRun.source === 'bulk' ? 'edit' : 'LLM run'} (${lastRun.count})`}
                className={buttonClass}
                onDone={finish}
              />
            </div>
          )}
          <button type="button" className={buttonClass} onClick={() => dialogRef.current.close()}>
            Cancel
          </button>
          <button
            type="button"
            onClick={apply}
            disabled={!edits.length || applying}
            className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {applying ? 'Applying...' : `Change ${plural(edits.length)}`}
          </button>
        </div>
      </form>
    </dialog>
  );
}
