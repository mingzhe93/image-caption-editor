const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFile } = require('child_process');
const { downloadFile } = require('./download');
const { RELEASE, assetsFor } = require('./llama-release');

const SERVER_BIN = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
const CLI_BIN = process.platform === 'win32' ? 'llama-cli.exe' : 'llama-cli';

const waitForClose = (child) =>
  new Promise((resolve) => {
    if (!child) {
      resolve();
      return;
    }
    child.on('close', () => resolve());
    child.on('exit', () => resolve());
  });

// Loading a large model from a slow disk can take minutes.
const READY_TIMEOUT_MS = 10 * 60 * 1000;

class SidecarManager {
  constructor(app) {
    this.app = app;
    this.child = null;
    this.downloads = new Map(); // destination path -> download in progress
    this.installs = new Map(); // install folder -> install in progress
    this.state = {
      running: false,
      backend: 'cpu',
      status: 'idle',
      port: null,
      baseURL: null,
      binDir: null,
      message: null,
      error: null,
      source: null,
      tag: null,
      progress: null,
      downloadedModel: null,
      downloadedMmproj: null,
      logs: [],
    };
    this.cacheRoot = path.join(this.app.getPath('userData'), 'llama', 'sidecar');
    this.modelsRoot = path.join(this.app.getPath('userData'), 'llama', 'models');
  }

  async getStatus() {
    return this.state;
  }

  appendLog(chunk) {
    const lines = chunk.toString().split(/\r?\n/).filter(Boolean);
    if (!lines.length) return;
    const maxLines = 200;
    const next = [...(this.state.logs || []), ...lines];
    const trimmed = next.length > maxLines ? next.slice(next.length - maxLines) : next;
    this.state = { ...this.state, logs: trimmed };
  }

  setProgress(progress) {
    this.state = { ...this.state, progress };
    return this.state;
  }

  async clearCache() {
    try {
      // stop running server before deleting files
      if (this.child) {
        await this.stop();
      }

      if (fs.existsSync(this.cacheRoot)) {
        fs.rmSync(this.cacheRoot, { recursive: true, force: true });
      }
      if (fs.existsSync(this.modelsRoot)) {
        fs.rmSync(this.modelsRoot, { recursive: true, force: true });
      }

      this.state = {
        ...this.state,
        downloadedModel: null,
        downloadedMmproj: null,
        binDir: null,
        message: 'Cleared downloaded backends and models',
        logs: [],
      };
      return { success: true, message: 'Cleared downloads' };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  async openCacheFolder(shell) {
    try {
      fs.mkdirSync(this.cacheRoot, { recursive: true });
      const result = await shell.openPath(this.cacheRoot);
      if (result) {
        return { success: false, error: result };
      }
      return { success: true, path: this.cacheRoot };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  getBackendChain(preferred, force) {
    if (force) {
      return [force];
    }
    const platform = process.platform;
    let baseChain = ['cpu'];

    if (platform === 'win32') {
      baseChain = ['cuda', 'vulkan', 'cpu'];
    } else if (platform === 'darwin') {
      baseChain = process.arch === 'arm64' ? ['metal', 'cpu'] : ['cpu'];
    }

    if (!preferred) {
      return baseChain;
    }

    const ordered = [preferred, ...baseChain];
    return [...new Set(ordered)]; // dedupe while preserving order
  }

  getCachedBackends(backend) {
    const dirs = [];
    if (!fs.existsSync(this.cacheRoot)) return dirs;
    const tags = fs.readdirSync(this.cacheRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const tag of tags) {
      const candidate = path.join(this.cacheRoot, tag.name, backend);
      if (fs.existsSync(candidate)) {
        dirs.push(candidate);
      }
    }
    return dirs;
  }

  async detectBestBackend() {
    const platform = process.platform;

    if (platform === 'win32') {
      // Prefer already-cached CUDA if present
      const cachedCuda = this.getCachedBackends('cuda');
      if (cachedCuda.length > 0) return 'cuda';

      let hasCuda = await this.commandExists('nvidia-smi');
      if (!hasCuda) {
        const alt = 'C:\\\\Windows\\\\System32\\\\nvidia-smi.exe';
        if (fs.existsSync(alt)) {
          hasCuda = await this.commandExists(alt);
        }
      }
      return hasCuda ? 'cuda' : 'vulkan';
    }

    if (platform === 'darwin') {
      return process.arch === 'arm64' ? 'metal' : 'cpu';
    }

    return 'cpu';
  }

  async commandExists(command) {
    try {
      await execFileAsync(command, ['--help'], { timeout: 1500 });
      return true;
    } catch {
      return false;
    }
  }

  async start(options = {}) {
    const chain = this.getBackendChain(
      options.preferredBackend || (await this.detectBestBackend()),
      options.forceBackend
    );
    let lastError = null;
    this.state = { ...this.state, status: 'starting', message: null, error: null };

    for (const backend of chain) {
      let ensured;
      if (options.useExisting) {
        if (!this.state.binDir || this.state.backend !== backend) {
          // Keep an earlier, more useful error (e.g. why CUDA failed verification).
          lastError = lastError || `Backend ${backend} not installed yet`;
          continue;
        }
        ensured = {
          ok: true,
          backend,
          binDir: this.state.binDir,
          serverPath: await this.findBinary(this.state.binDir, SERVER_BIN),
          cliPath: await this.findBinary(this.state.binDir, CLI_BIN),
          source: this.state.source,
          tag: this.state.tag,
          message: 'Using installed backend',
        };
      } else {
        ensured = await this.ensureBackend(backend);
      }
      if (!ensured.ok) {
        lastError = ensured.error;
        continue;
      }

      const verified = await this.verifyBackend(ensured.binDir, backend, ensured.cliPath);
      if (!verified.ok) {
        lastError = verified.error;
        continue;
      }

      const port = options.port || (await this.findFreePort());
      const serverPath = ensured.serverPath || (await this.findBinary(ensured.binDir, SERVER_BIN));
      const modelPath = options.modelPath || this.state.downloadedModel;
      const mmprojPath = options.mmprojPath || this.state.downloadedMmproj;
      const started = await this.launchServer(serverPath, port, modelPath, mmprojPath);
      if (!started.ok) {
        lastError = started.error;
        continue;
      }

      this.state = {
        running: true,
        backend,
        status: 'running',
        port,
        baseURL: `http://127.0.0.1:${port}/v1`,
        binDir: ensured.binDir,
        message: verified.message || started.message || ensured.message || `Running on ${backend}`,
        error: null,
        source: ensured.source,
        tag: ensured.tag,
        progress: null,
        logs: this.state.logs,
      };
      return this.state;
    }

    this.state = {
      ...this.state,
      running: false,
      status: 'error',
      baseURL: null,
      port: null,
      message: null,
      error: lastError || 'No backend succeeded',
    };
    return this.state;
  }

  async stop() {
    if (!this.child) {
      this.state = { ...this.state, running: false, status: 'stopped', baseURL: null, port: null };
      return this.state;
    }

    const child = this.child;
    this.child = null;
    child.kill();
    await waitForClose(child);
    this.state = { ...this.state, running: false, status: 'stopped', baseURL: null, port: null };
    return this.state;
  }

  async installAcceleration(preferredBackend) {
    const chain = this.getBackendChain(preferredBackend).filter((b) => b !== 'cpu');
    let lastError = null;

    for (const backend of chain) {
      const ensured = await this.ensureAcceleration(backend);
      if (ensured.ok) {
        return {
          success: true,
          backend,
          binDir: ensured.binDir,
          tag: ensured.tag,
          source: ensured.source,
          message: ensured.message || `Installed assets for ${backend}`,
        };
      }
      lastError = ensured.error;
    }

    return { success: false, error: lastError || 'No acceleration backend available' };
  }

  async ensureBackend(backend) {
    return this.ensureAcceleration(backend);
  }

  async ensureBackendOnly(preferredBackend) {
    const chain = this.getBackendChain(preferredBackend || (await this.detectBestBackend()), preferredBackend);
    let lastError = null;
    for (const backend of chain) {
      const ensured = await this.ensureBackend(backend);
      if (ensured.ok) {
        this.state = {
          ...this.state,
          backend: backend,
          status: 'idle',
          message: ensured.message || `Backend ${backend} ready`,
          source: ensured.source,
          tag: ensured.tag,
          binDir: ensured.binDir,
        };
        return { success: true, backend, binDir: ensured.binDir, message: this.state.message };
      }
      lastError = ensured.error;
    }
    return { success: false, error: lastError || 'No backend available' };
  }

  async ensureAcceleration(backend) {
    const pinnedDir = path.join(this.cacheRoot, RELEASE.tag, backend);
    const pinned = await this.describeInstall(backend, pinnedDir);
    if (pinned) return pinned;

    try {
      // Share an install already in progress; two would delete each other's staging folder.
      if (!this.installs.has(pinnedDir)) {
        const task = this.installPinned(backend, pinnedDir).finally(() => this.installs.delete(pinnedDir));
        this.installs.set(pinnedDir, task);
      }
      return await this.installs.get(pinnedDir);
    } catch (err) {
      // Offline or GitHub unreachable: an older cached build is better than nothing.
      for (const dir of this.getCachedBackends(backend)) {
        const older = await this.describeInstall(backend, dir);
        if (older) return { ...older, message: `${older.message}; update to ${RELEASE.tag} failed: ${err.message}` };
      }
      return { ok: false, error: `${backend}: ${err.message}` };
    } finally {
      this.setProgress(null);
    }
  }

  async describeInstall(backend, dir) {
    const serverPath = await this.findBinary(dir, SERVER_BIN);
    if (!serverPath) return null;
    const tag = path.basename(path.dirname(dir));
    return {
      ok: true,
      backend,
      binDir: path.dirname(serverPath),
      serverPath,
      cliPath: await this.findBinary(dir, CLI_BIN),
      source: 'download',
      tag,
      message: `Using ${backend} backend (${tag})`,
    };
  }

  // Unpacks into a staging folder and renames it at the end, so destDir only ever holds a full install.
  async installPinned(backend, destDir) {
    const assets = assetsFor({
      platform: process.platform,
      arch: process.arch,
      backend,
      gpu: backend === 'cuda' ? await this.queryNvidiaGpu() : null,
    });
    if (!assets) {
      throw new Error(`llama.cpp ${RELEASE.version} has no build for ${process.platform} ${process.arch}`);
    }

    // Not under cacheRoot/<tag>/<backend>, so getCachedBackends never mistakes it for an install.
    const staging = `${destDir}.staging`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    try {
      for (const asset of assets) {
        const archive = path.join(staging, asset.name);
        await this.download(asset.url, archive, asset.name, asset.sha256);
        this.setProgress({ label: `Extracting ${asset.name}`, loaded: 0, total: 0 });
        await this.extractArchive(archive, staging);
        fs.rmSync(archive, { force: true });
      }
      if (!(await this.findBinary(staging, SERVER_BIN))) {
        throw new Error(`${SERVER_BIN} not found in the downloaded files`);
      }
      fs.rmSync(destDir, { recursive: true, force: true });
      // Antivirus may briefly hold freshly extracted files open on Windows.
      await renameWithRetry(staging, destDir);
    } catch (err) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw err;
    }
    return this.describeInstall(backend, destDir);
  }

  async queryNvidiaGpu() {
    try {
      const { stdout } = await execFileAsync(
        'nvidia-smi',
        ['--query-gpu=driver_version,compute_cap', '--format=csv,noheader'],
        { timeout: 5000 }
      );
      return stdout.split(/\r?\n/)[0];
    } catch {
      return null;
    }
  }

  // Callers asking for a file that is already downloading share the same download.
  download(url, dest, name, sha256) {
    if (!this.downloads.has(dest)) {
      const label = `Downloading ${name}`;
      this.setProgress({ label, loaded: 0, total: 0 });
      const task = downloadFile(url, dest, {
        sha256,
        onProgress: (loaded, total) => this.setProgress({ label, loaded, total }),
      }).finally(() => this.downloads.delete(dest));
      this.downloads.set(dest, task);
    }
    return this.downloads.get(dest);
  }

  extractArchive(archive, destDir) {
    // Every supported OS ships tar. Windows' copy (bsdtar) also reads .zip; use its full path because
    // Git for Windows can put GNU tar, which does not, first on PATH.
    const tar =
      process.platform === 'win32'
        ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar';
    return execFileAsync(tar, ['-xf', archive, '-C', destDir], {});
  }

  async verifyBackend(binDir, backend, cliPath) {
    if (backend === 'cpu') {
      return { ok: true, message: 'CPU backend ready' };
    }

    const cli = cliPath || (await this.findBinary(binDir, CLI_BIN));
    if (!cli) {
      return { ok: false, error: `Missing ${CLI_BIN} for verification` };
    }

    return new Promise((resolve) => {
      const child = spawn(cli, ['--list-devices'], { cwd: binDir });
      let output = '';
      child.stdout.on('data', (d) => (output += d.toString()));
      child.stderr.on('data', (d) => (output += d.toString()));
      child.on('close', (code) => {
        if (code !== 0) {
          resolve({ ok: false, error: `${CLI_BIN} exited with code ${code}` });
          return;
        }

        const normalized = output.toLowerCase();
        if (backend === 'cuda' && !normalized.includes('cuda')) {
          resolve({ ok: false, error: 'CUDA device not detected; falling back' });
          return;
        }
        if (backend === 'vulkan' && !normalized.includes('vulkan')) {
          resolve({ ok: false, error: 'Vulkan device not detected; falling back' });
          return;
        }
        if (backend === 'metal' && !normalized.includes('metal')) {
          resolve({ ok: false, error: 'Metal device not detected; falling back' });
          return;
        }

        resolve({ ok: true, message: `Verified ${backend} backend` });
      });
    });
  }

  async launchServer(serverPath, port, modelPath, mmprojPath) {
    if (!serverPath || !fs.existsSync(serverPath)) {
      return { ok: false, error: `llama-server binary missing at ${serverPath}` };
    }

    if (!modelPath) {
      return { ok: false, error: 'Model path is required to start the captioner' };
    }
    const modelIsRemote = /^https?:\/\//i.test(modelPath);
    if (!modelIsRemote && !fs.existsSync(modelPath)) {
      return { ok: false, error: `Model file not found: ${modelPath}` };
    }

    const mmprojIsRemote = mmprojPath ? /^https?:\/\//i.test(mmprojPath) : false;
    if (mmprojPath && !mmprojIsRemote && !fs.existsSync(mmprojPath)) {
      return { ok: false, error: `mmproj file not found: ${mmprojPath}` };
    }

    if (this.child) {
      await this.stop();
    }

    this.state = { ...this.state, logs: [] };
    const args = ['--host', '127.0.0.1', '--port', String(port), '--model', modelPath];
    if (mmprojPath) {
      args.push('--mmproj', mmprojPath);
    }
    const child = spawn(serverPath, args, {
      cwd: path.dirname(serverPath),
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => this.appendLog(d));
    child.stderr.on('data', (d) => this.appendLog(d));

    this.child = child;
    // Covers crashes at any time, including long after a successful start. stop() clears
    // this.child first, so a deliberate stop is not reported as a crash.
    const onGone = (reason) => {
      if (this.child !== child) return;
      this.child = null;
      const lastLine = this.state.logs.filter((line) => /error|failed/i.test(line)).at(-1);
      this.state = {
        ...this.state,
        running: false,
        status: 'error',
        baseURL: null,
        port: null,
        message: null,
        error: lastLine ? `${reason}: ${lastLine}` : reason,
      };
    };
    child.on('error', (err) => onGone(`llama-server could not run (${err.message})`));
    // 'close' rather than 'exit': by then all log output has arrived.
    child.on('close', (code) => onGone(`llama-server stopped unexpectedly (code ${code})`));
    return this.waitUntilReady(child, port);
  }

  // /health answers 503 while the model loads and 200 once it can serve requests.
  async waitUntilReady(child, port) {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.child !== child) return { ok: false, error: this.state.error || 'llama-server was stopped' };
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
        if (res.ok && this.child === child) return { ok: true, message: 'llama-server ready' };
      } catch {
        // Not listening yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await this.stop();
    return { ok: false, error: 'llama-server did not become ready in time' };
  }

  async findBinary(rootDir, binaryName) {
    if (!rootDir || !fs.existsSync(rootDir)) return null;
    const entries = await fs.promises.readdir(rootDir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(rootDir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === binaryName.toLowerCase()) {
        return fullPath;
      }
      if (entry.isDirectory()) {
        const nested = await this.findBinary(fullPath, binaryName);
        if (nested) return nested;
      }
    }
    return null;
  }

  findFreePort() {
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address();
        srv.close(() => resolve(port));
      });
      srv.on('error', (err) => {
        reject(err);
      });
    });
  }

  async downloadModel(modelUrl, mmprojUrl) {
    if (!modelUrl) {
      throw new Error('Model URL is required');
    }
    fs.mkdirSync(this.modelsRoot, { recursive: true });

    const downloadOne = async (url) => {
      const parsed = new URL(url);
      const name = path.basename(parsed.pathname);
      const dest = path.join(this.modelsRoot, name);
      if (fs.existsSync(dest)) {
        return dest;
      }
      await this.download(url, dest, name);
      return dest;
    };

    const result = {};
    try {
      result.modelPath = await downloadOne(modelUrl);
      if (mmprojUrl) {
        result.mmprojPath = await downloadOne(mmprojUrl);
      }
    } finally {
      this.setProgress(null);
    }

    this.state = {
      ...this.state,
      downloadedModel: result.modelPath,
      downloadedMmproj: result.mmprojPath || null,
      message: 'Model download complete',
    };
    return result;
  }
}

const execFileAsync = (cmd, args, options) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });

const renameWithRetry = async (from, to, attempts = 5) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (err) {
      if (attempt >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }
};

module.exports = { SidecarManager };
