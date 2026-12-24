'use client';

import { useRouter } from 'next/navigation';
import { useState, useEffect, useCallback, useMemo, useSyncExternalStore } from 'react';
import BatchPanel, { useBatch } from './BatchPanel';
import { captionImage, findCaptionServer, imageUrl } from './captionClient';
import BulkEditDialog from './BulkEditDialog';
import HistoryDialog from './HistoryDialog';
import { captionStatuses, hasJournal, session, setReviewed } from './editorStore';

const toPosix = (p) => (p ? p.replace(/\\/g, '/') : '');

const statusBadges = {
  missing: { label: 'No caption', className: 'bg-gray-700 text-gray-300' },
  captioned: { label: 'Not reviewed', className: 'bg-gray-700 text-gray-100' },
  draft: { label: 'LLM draft', className: 'bg-amber-900/60 text-amber-200' },
  reviewed: { label: 'Reviewed', className: 'bg-emerald-900/60 text-emerald-200' },
};

// Filters steer Next and Previous rather than hiding images, so numbering stays put and the
// current image does not vanish when its status changes.
const filters = {
  all: { label: 'All images', matches: () => true },
  missing: { label: 'No caption', matches: (status) => status === 'missing' },
  draft: { label: 'LLM drafts', matches: (status) => status === 'draft' },
  unreviewed: { label: 'To review', matches: (status) => status === 'draft' || status === 'captioned' },
  reviewed: { label: 'Reviewed', matches: (status) => status === 'reviewed' },
};

function DirectoryPicker({ isOpen, onClose, onSelect }) {
  const [currentPath, setCurrentPath] = useState('');
  const [dirs, setDirs] = useState([]);
  const [parentPath, setParentPath] = useState('');
  const [loading, setLoading] = useState(false);

  const getParentPath = useCallback((p) => {
    if (!p) return '';
    const normalized = p.replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = normalized.split('/');
    if (parts.length <= 1) return normalized || '/';
    parts.pop();
    return parts.join('/') || '/';
  }, []);

  const loadDirs = useCallback(async (path) => {
    setLoading(true);
    try {
      // Check if running in Electron
      if (typeof window !== 'undefined' && window.electronAPI) {
        const data = await window.electronAPI.getDirs(path || '');
        if (!data.error) {
          setCurrentPath(data.path);
          setParentPath(data.parent || '');
          setDirs(data.directories);
        }
      } else {
        // Fallback to HTTP API for web mode
        const url = path ? `/api/dirs?path=${encodeURIComponent(path)}` : '/api/dirs';
        const res = await fetch(url);
        const data = await res.json();
        if (!data.error) {
          setCurrentPath(data.path);
          setParentPath(data.parent || '');
          setDirs(data.directories);
        }
      }
    } catch (err) {
      console.error('Failed to load dirs', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen && !currentPath) {
      loadDirs('');
    }
  }, [isOpen, currentPath, loadDirs]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div className="bg-gray-800 p-6 rounded-lg w-[600px] max-h-[80vh] flex flex-col shadow-xl border border-gray-700">
        <h2 className="text-xl font-bold mb-4 text-white">Select Folder</h2>
        <div className="mb-4 text-sm text-gray-400 break-all">
          Current: {currentPath}
        </div>
        <div className="flex-1 overflow-y-auto min-h-[300px] border border-gray-700 rounded bg-gray-900 p-2">
          {loading ? (
            <div className="text-gray-500 p-2">Loading...</div>
          ) : (
            <ul className="space-y-1">
              <li 
                className="p-2 hover:bg-gray-700 cursor-pointer text-blue-400"
                onClick={() => {
                  const nextPath = parentPath || getParentPath(currentPath);
                  if (nextPath) loadDirs(nextPath);
                }}
              >
                .. (Parent Directory)
              </li>
              {dirs.map(dir => (
                <li 
                  key={dir}
                  className="p-2 hover:bg-gray-700 cursor-pointer flex items-center gap-2"
                  onClick={() => loadDirs(`${currentPath === '/' ? '' : currentPath}/${dir}`)}
                >
                  <svg
                    aria-hidden="true"
                    className="w-4 h-4 text-yellow-500"
                    fill="none"
                    viewBox="0 0 24 24"
                    strokeWidth={1.8}
                    stroke="currentColor"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v7a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"
                    />
                  </svg>
                  {dir}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button 
            onClick={onClose}
            className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded"
          >
            Cancel
          </button>
          <button 
            onClick={() => { onSelect(currentPath); onClose(); }}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-700 rounded font-bold"
          >
            Select This Folder
          </button>
        </div>
      </div>
    </div>
  );
}

export default function Home() {
  const router = useRouter();
  const SESSION_KEY = 'ice:lastSession';
  const [directory, setDirectory] = useState(''); // text in the path box; may not be loaded yet
  const [loadedDirectory, setLoadedDirectory] = useState(''); // folder that `files` came from
  const [files, setFiles] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const caption = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const statuses = useSyncExternalStore(
    captionStatuses.subscribe,
    captionStatuses.getSnapshot,
    captionStatuses.getSnapshot
  );
  const [filter, setFilter] = useState('all');
  const [bulkOpen, setBulkOpen] = useState(false);
  const [historyPath, setHistoryPath] = useState(null);
  const [jumpInput, setJumpInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState('');
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [llmStatus, setLlmStatus] = useState({ available: false, external: false });
  const [captioningPath, setCaptioningPath] = useState(null); // caption file being generated, if any
  const autoCaptioning = captioningPath !== null;
  const [batchOpen, setBatchOpen] = useState(false);
  const batchStatus = useBatch().status;
  const batchRunning = ['scanning', 'running', 'pausing'].includes(batchStatus);

  useEffect(() => {
    if (typeof window === 'undefined' || !loadedDirectory || files.length === 0 || currentIndex < 0) return;
    const payload = {
      directory: loadedDirectory,
      index: Number.isInteger(currentIndex) ? currentIndex : -1,
    };
    window.localStorage.setItem(SESSION_KEY, JSON.stringify(payload));
  }, [loadedDirectory, currentIndex, files.length]);

  // Poll for a usable captioning server (local sidecar or external endpoint)
  useEffect(() => {
    let active = true;
    const check = async () => {
      const server = await findCaptionServer().catch(() => ({ baseURL: '', external: false }));
      if (active) setLlmStatus({ available: !!server.baseURL, external: server.external });
    };

    check();
    const id = setInterval(check, 3000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, []);

  // Returns false if there are unsaved edits that could not be written; callers must then stay put.
  const saveCurrent = useCallback(async () => {
    if (session.isDirty()) setStatus('Saving...');
    const result = await session.save();
    if (!result.ok) {
      setStatus(`Save failed, your edit is still here: ${result.error}`);
      return false;
    }
    if (result.written) {
      setStatus('Saved!');
      setTimeout(() => setStatus((s) => (s === 'Saved!' ? '' : s)), 1000);
    }
    return true;
  }, []);

  const loadFiles = useCallback(async (dir, options = {}) => {
    const { initialIndex = null } = options;
    if (!dir) return;
    if (!(await saveCurrent())) return;
    setLoading(true);
    setStatus('Loading files...');
    try {
      let data;
      if (typeof window !== 'undefined' && window.electronAPI) {
        data = await window.electronAPI.getFiles(dir);
      } else {
        const res = await fetch(`/api/files?path=${encodeURIComponent(dir)}`);
        data = await res.json();
      }
      
      if (data.error) {
        setStatus(`Error: ${data.error}`);
      } else {
        // Again, for anything typed while the folder was being read.
        if (!(await saveCurrent())) return;
        captionStatuses.replace(
          Object.fromEntries(
            data.files.map((f) => [
              `${toPosix(dir)}/${f.baseName}.txt`,
              f.status || (f.text ? 'captioned' : 'missing'),
            ])
          )
        );
        setFiles(data.files);
        setLoadedDirectory(dir);
        const missingCaptions = data.files.filter((f) => !f.text).length;
        if (data.files.length > 0) {
          const targetIndex = Number.isInteger(initialIndex)
            ? Math.min(Math.max(initialIndex, 0), data.files.length - 1)
            : 0;
          setCurrentIndex(targetIndex);
          // Not an alert: that would block the page, and any batch running in it.
          setStatus(
            missingCaptions > 0
              ? `Loaded ${data.files.length} images, ${missingCaptions} without captions.`
              : `Loaded ${data.files.length} images.`
          );
        } else {
          setStatus('No image files found.');
          setCurrentIndex(-1);
        }
      }
    } catch (err) {
      setStatus('Failed to load files.');
    } finally {
      setLoading(false);
    }
  }, [saveCurrent]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(SESSION_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed?.directory) {
        setDirectory(parsed.directory);
        const idx = Number.isInteger(parsed.index) ? parsed.index : null;
        loadFiles(parsed.directory, { initialIndex: idx });
      }
    } catch (err) {
      console.error('Failed to restore last session', err);
    }
  }, [loadFiles]);

  const currentFile = files[currentIndex];
  const currentTextPath = currentFile ? `${toPosix(loadedDirectory)}/${currentFile.baseName}.txt` : null;
  const currentImagePath = currentFile ? `${toPosix(loadedDirectory)}/${currentFile.image}` : null;

  // `files` is a dependency so that reloading the same folder re-reads the caption from disk.
  useEffect(() => {
    if (!currentTextPath) {
      session.close();
      return;
    }
    session.open(currentTextPath).then((result) => {
      if (result.restoredDraft) setStatus('Generated caption ready. Review and save.');
    });
  }, [currentTextPath, files]);

  useEffect(() => {
    if (currentIndex < 0 || files.length === 0) {
      setJumpInput('');
      return;
    }
    setJumpInput(String(currentIndex + 1));
  }, [currentIndex, files.length]);

  // Index of the nearest image matching a filter, walking from `start` in steps of `step`, or -1.
  const findMatch = useCallback(
    (name, start, step) => {
      const latest = captionStatuses.getSnapshot();
      for (let i = start; i >= 0 && i < files.length; i += step) {
        if (filters[name].matches(latest[`${toPosix(loadedDirectory)}/${files[i].baseName}.txt`])) return i;
      }
      return -1;
    },
    [files, loadedDirectory]
  );

  const handleNavigation = useCallback(
    async (direction) => {
      if (!(await saveCurrent())) return;
      const step = direction === 'next' ? 1 : -1;
      if (filter === 'all') {
        setCurrentIndex((prev) => Math.min(Math.max(prev + step, 0), files.length - 1));
        return;
      }
      const index = findMatch(filter, currentIndex + step, step);
      if (index >= 0) setCurrentIndex(index);
      else setStatus(`No ${direction === 'next' ? 'later' : 'earlier'} image matches "${filters[filter].label}".`);
    },
    [currentIndex, files.length, filter, findMatch, saveCurrent]
  );

  // Stays put if the current image matches, otherwise goes to the next match, then the first.
  const changeFilter = async (name) => {
    if (!(await saveCurrent())) return;
    setFilter(name);
    const later = findMatch(name, currentIndex, 1);
    const index = later >= 0 ? later : findMatch(name, 0, 1);
    if (index >= 0) setCurrentIndex(index);
    else setStatus(`No image matches "${filters[name].label}".`);
  };

  const toggleReviewed = async () => {
    if (!(await saveCurrent())) return;
    try {
      await setReviewed(currentTextPath, captionStatuses.getSnapshot()[currentTextPath] !== 'reviewed');
    } catch (err) {
      setStatus(err.message);
    }
  };

  // Approves this caption and moves to the next one, wrapping around, that still needs review.
  const reviewAndNext = useCallback(async () => {
    if (!hasJournal() || !currentTextPath || !(await saveCurrent())) return;
    try {
      await setReviewed(currentTextPath, true);
    } catch (err) {
      setStatus(err.message);
      return;
    }
    const latest = captionStatuses.getSnapshot();
    for (let step = 1; step < files.length; step += 1) {
      const index = (currentIndex + step) % files.length;
      if (latest[`${toPosix(loadedDirectory)}/${files[index].baseName}.txt`] !== 'reviewed') {
        setCurrentIndex(index);
        return;
      }
    }
    setStatus('Every caption in this folder is reviewed.');
  }, [currentIndex, currentTextPath, files, loadedDirectory, saveCurrent]);

  const handleJump = async () => {
    const target = parseInt(jumpInput, 10);
    if (Number.isNaN(target)) {
      setStatus('Enter a valid number');
      return;
    }

    // Convert to zero-based index
    const nextIndex = target - 1;
    if (nextIndex < 0 || nextIndex >= files.length) {
      setStatus(`Enter a number between 1 and ${files.length}`);
      return;
    }

    if (!(await saveCurrent())) return;
    setCurrentIndex(nextIndex);
  };

  const batchItems = useMemo(
    () =>
      files.map((file) => ({
        name: file.image,
        imagePath: `${toPosix(loadedDirectory)}/${file.image}`,
        textPath: `${toPosix(loadedDirectory)}/${file.baseName}.txt`,
      })),
    [files, loadedDirectory]
  );

  const autoCaptionCurrentImage = async () => {
    if (autoCaptioning || !currentFile) return;
    // Pin the target now: the user may move to another image before the response arrives.
    const targetTextPath = currentTextPath;
    const imageName = currentFile.image;
    setCaptioningPath(targetTextPath);
    setStatus('Captioning current image...');
    try {
      const text = await captionImage(currentImagePath);
      const outcome = session.applyGenerated(targetTextPath, text);
      setStatus(
        outcome === 'applied'
          ? 'Caption generated. Review and save.'
          : `Caption for ${imageName} is ready. Go back to it to review.`
      );
    } catch (err) {
      setStatus(err?.message || 'Caption failed.');
    } finally {
      setCaptioningPath(null);
    }
  };

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (document.querySelector('dialog[open]')) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        reviewAndNext();
      }
      // Ctrl+S or Cmd+S to save
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        saveCurrent();
      }
      
      // Navigation with Auto-save
      // Support both Ctrl and Cmd for cross-platform
      if ((e.ctrlKey || e.metaKey) && e.key === 'ArrowRight') {
        e.preventDefault();
        handleNavigation('next');
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'ArrowLeft') {
        e.preventDefault();
        handleNavigation('prev');
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleNavigation, reviewAndNext, saveCurrent]);

  const statusCounts = useMemo(() => {
    const counts = { missing: 0, captioned: 0, draft: 0, reviewed: 0 };
    batchItems.forEach((item) => (counts[statuses[item.textPath] || 'missing'] += 1));
    return counts;
  }, [batchItems, statuses]);
  const captionNames = useMemo(() => [...new Set(files.map((file) => `${file.baseName}.txt`))], [files]);
  const countMatching = (name) =>
    Object.entries(statusCounts).reduce((sum, [status, n]) => sum + (filters[name].matches(status) ? n : 0), 0);
  const badge = statusBadges[statuses[currentTextPath]] || statusBadges.missing;

  return (
    <main className="h-screen p-8 bg-gray-900 text-gray-100 flex flex-col gap-6 overflow-hidden">
      <header className="flex gap-4 items-center bg-gray-800 p-4 rounded-lg shadow-md">
        <div className="flex items-center gap-3 flex-1 min-w-0">
          <button
            onClick={() => setIsPickerOpen(true)}
            className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded border border-gray-600"
          >
            <span className="flex items-center gap-2">
              <svg
                aria-hidden="true"
                className="w-4 h-4"
                fill="none"
                viewBox="0 0 24 24"
                strokeWidth={1.8}
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v7a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"
                />
              </svg>
              <span>Browse</span>
            </span>
          </button>
          <input
            type="text"
            placeholder="Enter absolute directory path..."
            className="flex-1 min-w-0 p-2 rounded bg-gray-700 border border-gray-600 focus:outline-none focus:border-blue-500"
            value={directory}
            onChange={(e) => setDirectory(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && loadFiles(directory)}
          />
          <button
            onClick={() => loadFiles(directory)}
            disabled={loading}
            className="px-6 py-2 bg-blue-600 hover:bg-blue-700 rounded font-semibold disabled:opacity-50 whitespace-nowrap"
          >
            {loading ? 'Loading...' : 'Load'}
          </button>
          <button
            type="button"
            onClick={() => setBatchOpen(true)}
            disabled={files.length === 0 || batchOpen || batchStatus !== 'idle'}
            className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded border border-gray-600 font-semibold whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
            title="Caption every image in this folder"
          >
            Caption folder
          </button>
          {hasJournal() && (
            <button
              type="button"
              onClick={() => setBulkOpen(true)}
              disabled={files.length === 0 || batchRunning}
              className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded border border-gray-600 font-semibold whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
              title="Find and replace, or add a trigger word, in every caption"
            >
              Edit captions
            </button>
          )}
        </div>
        <div className="flex-none flex items-center justify-end gap-3">
          <div
            className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-sm font-semibold ${
              llmStatus.available
                ? 'bg-emerald-700/30 border-emerald-500/60 text-emerald-200 animate-pulse'
                : 'bg-gray-800 border-gray-700 text-gray-300'
            }`}
            title={
              llmStatus.available
                ? llmStatus.external
                  ? 'Using the external endpoint from Advanced settings'
                  : 'Local captioning sidecar running'
                : 'Start the captioning service to enable LLM captioning'
            }
          >
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                llmStatus.available
                  ? 'bg-emerald-400 shadow-[0_0_0_4px_rgba(16,185,129,0.25)]'
                  : 'bg-gray-500'
              }`}
            />
            <span>{llmStatus.available ? 'LLM captioning available' : 'LLM service unavailable'}</span>
          </div>
          <a
            href="/captioner/"
            onClick={async (e) => {
              e.preventDefault();
              // Client-side navigation keeps a running batch alive; a page load would end it.
              if (await saveCurrent()) router.push('/captioner/');
            }}
            className="w-full md:w-auto inline-flex items-center justify-center gap-2 px-5 py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg font-semibold shadow-lg shadow-indigo-900/30 transition-colors"
          >
            Auto Captioning Service
          </a>
        </div>
      </header>

      <DirectoryPicker 
        isOpen={isPickerOpen} 
        onClose={() => setIsPickerOpen(false)}
        onSelect={(path) => {
          setDirectory(path);
          loadFiles(path);
        }}
      />

      {status && (
        <div className="fixed top-20 left-1/2 -translate-x-1/2 bg-black/70 text-white px-4 py-2 rounded-full backdrop-blur-sm shadow-lg z-50 animate-fade-in-out pointer-events-none">
          {status}
        </div>
      )}

      <BatchPanel
        open={batchOpen && files.length > 0}
        onClose={() => setBatchOpen(false)}
        items={batchItems}
        folder={toPosix(loadedDirectory)}
        onMessage={setStatus}
        serverAvailable={llmStatus.available}
      />

      {currentFile && (
        <div className="flex-1 flex gap-6 min-h-0">
          {/* Image Viewer */}
          <div className="flex-1 min-h-0 bg-gray-800 rounded-lg flex items-center justify-center p-4 shadow-inner overflow-hidden relative">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={imageUrl(currentImagePath)}
              alt={currentFile.baseName}
              className="max-w-full max-h-full h-full object-contain"
            />
             <div className="absolute bottom-4 left-4 bg-black/50 px-2 py-1 rounded text-xs">
                {currentFile.image} ({currentIndex + 1}/{files.length})
             </div>
          </div>

          {/* Caption Editor */}
          <div className="flex-1 flex flex-col gap-4 min-h-0">
            {hasJournal() && (
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <span className={`px-2.5 py-1 rounded-full font-semibold ${badge.className}`}>{badge.label}</span>
                <label className="flex items-center gap-2 text-gray-400">
                  Show
                  <select
                    value={filter}
                    onChange={(e) => changeFilter(e.target.value)}
                    className="px-2 py-1.5 rounded-lg bg-gray-700 border border-gray-600 text-gray-100"
                    title="Next and Previous go only to these images"
                  >
                    {Object.entries(filters).map(([name, { label }]) => (
                      <option key={name} value={name}>
                        {label} ({countMatching(name)})
                      </option>
                    ))}
                  </select>
                </label>
                <div className="ml-auto flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setHistoryPath(currentTextPath)}
                    className="px-3 py-1.5 rounded-lg bg-gray-700 hover:bg-gray-600 border border-gray-600 font-semibold"
                  >
                    History
                  </button>
                  <button
                    type="button"
                    onClick={toggleReviewed}
                    className="px-3 py-1.5 rounded-lg bg-gray-700 hover:bg-gray-600 border border-gray-600 font-semibold"
                    title="Ctrl+Enter marks it reviewed and goes to the next one that is not"
                  >
                    {statuses[currentTextPath] === 'reviewed' ? 'Unmark reviewed' : 'Mark reviewed'}
                  </button>
                </div>
              </div>
            )}
            <textarea
              className="flex-1 w-full p-4 bg-gray-800 rounded-lg border border-gray-700 focus:outline-none focus:border-blue-500 resize-none font-mono text-lg leading-relaxed min-h-0"
              value={caption?.text ?? ''}
              onChange={(e) => session.edit(e.target.value)}
              readOnly={caption?.state !== 'ready' || captioningPath === currentTextPath}
              placeholder={
                caption?.state === 'error'
                  ? `Could not read this caption (${caption.error}). Editing is off so the file is not overwritten.`
                  : 'Enter caption here...'
              }
            />
            
            <div className="flex justify-between items-center bg-gray-800 p-3 rounded-xl border border-gray-700 shadow-sm mt-auto">
              {/* Navigation Group */}
              <div className="flex items-center gap-3">
                <button
                  onClick={() => handleNavigation('prev')}
                  disabled={currentIndex === 0}
                  className="p-2 bg-gray-700 hover:bg-gray-600 rounded-lg disabled:opacity-30 disabled:cursor-not-allowed transition-colors text-gray-300"
                  title="Previous (Ctrl+Left)"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-5 h-5">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5L8.25 12l7.5-7.5" />
                  </svg>
                </button>

                {/* Jump Control */}
                <div className="flex items-center gap-2 bg-gray-900 px-3 py-1.5 rounded-lg border border-gray-700 focus-within:border-blue-500 transition-colors">
                  <span className="text-gray-500 text-sm font-medium">#</span>
                  <input
                    type="number"
                    min={1}
                    max={files.length}
                    value={jumpInput}
                    onChange={(e) => setJumpInput(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleJump()}
                    className="w-12 bg-transparent text-center font-mono text-sm focus:outline-none text-white appearance-none"
                    placeholder={currentIndex + 1}
                  />
                  <span className="text-gray-600 text-sm select-none">/ {files.length}</span>
                  <button 
                    onClick={handleJump}
                    className="ml-1 text-blue-500 hover:text-blue-400 text-xs font-bold uppercase tracking-wider px-1"
                  >
                    Go
                  </button>
                </div>

                <button
                  onClick={() => handleNavigation('next')}
                  disabled={currentIndex === files.length - 1}
                  className="p-2 bg-gray-700 hover:bg-gray-600 rounded-lg disabled:opacity-30 disabled:cursor-not-allowed transition-colors text-gray-300"
                  title="Next (Ctrl+Right)"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-5 h-5">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
                  </svg>
                </button>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={autoCaptionCurrentImage}
                  disabled={autoCaptioning || batchRunning || !llmStatus.available || !currentFile}
                  className="flex items-center gap-2 px-4 py-2 bg-emerald-700 hover:bg-emerald-600 text-white rounded-lg font-semibold shadow-lg shadow-emerald-900/20 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
                  title="Send this image to the captioning service"
                >
                  {autoCaptioning ? (
                    <>
                      <svg className="animate-spin h-4 w-4 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4l3-3-3-3v4a8 8 0 00-8 8h4z"></path>
                      </svg>
                      <span>Captioning...</span>
                    </>
                  ) : (
                    <>
                      <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-5 h-5">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h6" />
                        <path strokeLinecap="round" strokeLinejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                      <span>Caption with LLM</span>
                    </>
                  )}
                </button>

                {/* Save Button */}
                <button
                  onClick={saveCurrent}
                  className="flex items-center gap-2 px-6 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg font-semibold shadow-lg shadow-blue-900/20 transition-all active:scale-95"
                  title="Save (Ctrl+S)"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-5 h-5">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                  </svg>
                  <span>Save</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      
      {bulkOpen && (
        <BulkEditDialog
          folder={toPosix(loadedDirectory)}
          names={captionNames}
          onMessage={setStatus}
          onClose={() => setBulkOpen(false)}
        />
      )}

      {historyPath && (
        <HistoryDialog
          path={historyPath}
          onUse={(text) => session.applyVersion(historyPath, text)}
          onClose={() => setHistoryPath(null)}
        />
      )}

      {!currentFile && files.length === 0 && !loading && (
        <div className="flex-1 flex items-center justify-center text-gray-500">
          Select a directory to get started.
        </div>
      )}
    </main>
  );
}
