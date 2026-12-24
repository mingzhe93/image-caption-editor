# Image Caption Editor

A desktop app for viewing, writing and generating captions for folders of images, such as training datasets. Each image is paired with a text file of the same name: `photo_001.jpg` and `photo_001.txt`.

This is a hobby project (I got too triggered opening images and caption pairs manually), built with help from AI tools.

## Features

**Editing**
- Captions save automatically when you move to another image, and only if they changed.
- Jump to any image by number, and pick up where you left off next time.
- Every caption is backed up before it is replaced. **History** brings back an earlier version.

**Captioning with a local model**
- Caption the open image, or a whole folder with pause, resume, stop and retry.
- Choose a caption style: detailed natural language, short, tags, or your own prompt. A folder run keeps the style it started with.
- By default a folder run only fills in missing captions, so an interrupted run can simply be started again.
- Runs llama.cpp on your own machine, or uses any OpenAI-compatible endpoint. Use the preset models or your own.

**Working on a dataset**
- **Edit captions**: find and replace, or add a trigger word, across the folder, with a preview.
- **Undo** a whole folder run or edit. Captions you changed afterwards are kept.
- **Review status**: model captions start as drafts until you mark them reviewed.
- **Show** menu: step through only the images with no caption, drafts, captions to review, or reviewed ones.

## Using the app

1. Click **Browse** and choose a folder, then **Select This Folder**. Supported images: `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`.
2. Write or edit the caption. It is saved to the matching `.txt` file when you move on.

| Shortcut (`Cmd` on macOS) | Action |
| --- | --- |
| `Ctrl+S` | Save |
| `Ctrl+Right` / `Ctrl+Left` | Next / previous image |
| `Ctrl+Enter` | Mark as reviewed and go to the next caption that is not |

### Generating captions

1. Open **Auto Captioning Service** and click **Use GPU** or **Use CPU** to download llama.cpp. The CUDA version is about 650 MB.
2. Choose a preset, or enter your own model and mmproj URLs, and click **Download model**.
3. Click **Serve model** and wait until the status says it is running.
4. Back in the editor, choose a caption style, then use **Caption** for one image or **Caption folder** for all of them.

To use another server instead (Ollama, LM Studio, OpenRouter and so on), enter its URL under **Advanced settings**. Your custom prompt and the token limit are there too. The API key is stored unencrypted on your computer.

After the downloads, everything works offline. The next time you open the app, just choose your model and click **Serve model**.

| Platform | Local captioning |
| --- | --- |
| Windows x64 | CUDA, Vulkan or CPU |
| macOS, Apple silicon | Metal or CPU (not yet tested with the current llama.cpp build) |
| Linux | CPU (not yet tested with the current llama.cpp build) |
| macOS, Intel | Not available; use an external endpoint |

### Where your data is kept

Captions stay next to your images. Everything else is in the app's data folder, `%APPDATA%\Image Caption Editor` on Windows:

- `caption-history/`: backups and review status, one file per image folder. They are tied to the folder's path, so moving or renaming the folder leaves them behind. Old versions are not cleaned up automatically.
- `llama/`: downloaded llama.cpp builds and models. **Delete downloads** on the captioning page removes them.

## Development

```bash
npm install
npm run electron:dev   # app with hot reload
npm test
npm run lint
```

`npm run dev` serves the editor in a browser at http://localhost:3000. That web mode has no local captioning, history, review status or folder-wide edits, and does **not** back up captions.

### Building installers

```bash
npm run dist:win              # Windows
npm run dist                  # current system
npm run dist -- --mac --win   # both, from a Mac with Wine installed
```

The results go to `dist/`: an installer and a portable `.exe` for Windows, a `.dmg` and `.zip` for macOS. Mac builds must be made on a Mac.

If a Windows build stops with `Cannot create symbolic link`, turn on Developer Mode in Windows settings, or build from a terminal opened as administrator.

The build compiles the UI to static files in `out/`, moving `src/app/api` away while it does so because static exports cannot contain API routes. If a build is killed halfway, move `api_temp_backup` back to `src/app/api`.

### How it fits together

| Path | Purpose |
| --- | --- |
| `electron/main.js`, `preload.js` | Window, file access and IPC |
| `electron/caption-journal.js` | The only code that writes captions: backups, history, undo, review status |
| `electron/sidecar.js`, `download.js` | Installs and runs llama.cpp |
| `electron/llama-release.js` | The pinned llama.cpp build and its checksums, with upgrade steps |
| `src/app/page.js` | Editor |
| `src/app/captionSession.js` | The open caption, tied to the file it was loaded from |
| `src/app/batchCaptioner.js` | Folder captioning job |
| `src/app/captionClient.js` | Requests to the captioning server |
| `src/app/captionStyles.js` | Prompts for each caption style |
| `src/app/bulkEdit.js` | Find and replace, trigger words |
| `src/app/editorStore.js` | State that must survive switching pages |
| `src/app/captioner/` | Captioning service and advanced settings pages |
| `src/app/api/` | File access for web mode only |

Built with Electron 39, Next.js 16, React 19 and Tailwind CSS 4. New features that change captions should go through `caption-journal.js`, so that they are backed up and can be undone.

## Roadmap

- Newer default models
- Thumbnail strip and search
- Limit file access to the chosen folder, and encrypt the API key
