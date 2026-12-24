// The llama.cpp build this app is tested with.
//
// Pinned on purpose: "latest" changes under us, and since v1.0 the stable release (vX.Y.Z) holds
// no binaries, only nightly-tag.txt naming the bNNNNN build that does. To upgrade: read that file
// from the new stable release, then update the tag, names and sha256 digests (from the GitHub
// release API) below, and re-test.
const RELEASE = { version: 'v1.2.0', tag: 'b13368' };

const BASE_URL = `https://github.com/ggml-org/llama.cpp/releases/download/${RELEASE.tag}`;

const asset = (name, sha256) => ({ name, sha256, url: `${BASE_URL}/${name}` });

const ASSETS = {
  'win32-cpu': [
    asset('llama-b13368-bin-win-cpu-x64.zip', '6ddc1b22f4d41c191097cb1474e6ccc64d76f006c2b178cb04c61e64cddc103f'),
  ],
  'win32-vulkan': [
    asset('llama-b13368-bin-win-vulkan-x64.zip', '77549767d85ad0fa04d8c5823394baad7b24ee032e2f444b065c65d51e125a07'),
  ],
  'win32-cuda-12': [
    asset('llama-b13368-bin-win-cuda-12.4-x64.zip', '3295675782a69300436556f588fc56c3bd09200c6c9a259aca1114c0bcd56654'),
    asset('cudart-llama-bin-win-cuda-12.4-x64.zip', '8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6'),
  ],
  'win32-cuda-13': [
    asset('llama-b13368-bin-win-cuda-13.5-x64.zip', '587ec596e095bfdfa796197e47a8cd7116e580bf654d853f46fa5dd6e4efe70e'),
    asset('cudart-llama-bin-win-cuda-13.5-x64.zip', 'c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba'),
  ],
  'darwin-arm64': [
    asset('llama-b13368-bin-macos-arm64.tar.gz', '615d610946ca893197d29d6fe4fced29db4a65aafc06c6883617902cdf8b066c'),
  ],
  'linux-x64': [
    asset('llama-b13368-bin-ubuntu-x64.tar.gz', '20bc773e5520fd593df1cd7f51d9845f4b7e565296fbda940db739727358ba83'),
  ],
  'linux-arm64': [
    asset('llama-b13368-bin-ubuntu-arm64.tar.gz', 'd8d87879ea308f4f3e6bfcd2ed2b913e39da20d1da890958607be6aa51494580'),
  ],
};

// `gpu` is one "driver_version, compute_cap" line from nvidia-smi, e.g. "621.47, 12.0".
// CUDA 13 needs driver 580+ and dropped GPUs older than Turing (compute capability 7.5).
const cudaMajorFor = (gpu) => {
  const [driver, computeCap] = String(gpu || '').split(',').map((v) => parseFloat(v));
  return driver >= 580 && computeCap >= 7.5 ? 13 : 12;
};

// Returns the files to download, or null if llama.cpp ships no build for this combination.
const assetsFor = ({ platform, arch, backend, gpu }) => {
  if (platform === 'win32') {
    const key = backend === 'cuda' ? `cuda-${cudaMajorFor(gpu)}` : backend;
    return ASSETS[`win32-${key}`] || null;
  }
  // The macOS build covers both Metal and CPU.
  if (platform === 'darwin') return ['metal', 'cpu'].includes(backend) ? ASSETS[`darwin-${arch}`] || null : null;
  return backend === 'cpu' ? ASSETS[`${platform}-${arch}`] || null : null;
};

module.exports = { RELEASE, assetsFor, cudaMajorFor };
