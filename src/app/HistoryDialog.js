import { useEffect, useRef, useState } from 'react';

const replacedBy = {
  user: 'Before your edit',
  generated: 'Before an LLM caption',
  bulk: 'Before a folder-wide edit',
  undo: 'Before an undo',
};

// Mount it to open it. onUse receives the chosen text; nothing is saved here.
export default function HistoryDialog({ path, onUse, onClose }) {
  const dialogRef = useRef(null);
  const [versions, setVersions] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    dialogRef.current.showModal();
  }, []);

  useEffect(() => {
    let active = true;
    window.electronAPI.getHistory(path).then((result) => {
      if (!active) return;
      if (result.error) setError(result.error);
      else setVersions(result.versions);
    });
    return () => {
      active = false;
    };
  }, [path]);

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-labelledby="history-title"
      className="m-auto w-[640px] max-w-[90vw] max-h-[80vh] rounded-lg border border-gray-700 bg-gray-800 text-gray-100 p-6 shadow-xl backdrop:bg-black/50"
    >
      <div className="flex items-center justify-between mb-4">
        <h2 id="history-title" className="text-xl font-bold">
          Earlier versions
        </h2>
        <button
          type="button"
          onClick={() => dialogRef.current.close()}
          className="px-3 py-1.5 rounded-lg bg-gray-700 hover:bg-gray-600 border border-gray-600 text-sm font-semibold"
        >
          Close
        </button>
      </div>
      {error && <p className="text-red-300">{error}</p>}
      {!error && !versions && <p className="text-gray-400">Loading...</p>}
      {versions?.length === 0 && <p className="text-gray-400">This caption has no earlier versions.</p>}
      <ul className="space-y-3">
        {versions?.map((version) => (
          <li key={version.replacedAt} className="rounded-lg border border-gray-700 bg-gray-900 p-3">
            <div className="flex items-center justify-between gap-3 mb-2 text-xs text-gray-400">
              <span>
                {replacedBy[version.replacedBy] || 'Earlier version'}, {new Date(version.replacedAt).toLocaleString()}
              </span>
              <button
                type="button"
                onClick={() => {
                  onUse(version.text);
                  dialogRef.current.close();
                }}
                className="px-3 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white font-semibold whitespace-nowrap"
              >
                Use this version
              </button>
            </div>
            <p className="whitespace-pre-wrap break-words text-sm max-h-40 overflow-y-auto">{version.text}</p>
          </li>
        ))}
      </ul>
    </dialog>
  );
}
