const fs = require('fs');
const crypto = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const USER_AGENT = 'image-caption-editor';

// Downloads to `<dest>.partial` and renames only once the size (and checksum, if given) is right,
// so a file under its final name is always complete.
const downloadFile = async (url, dest, { sha256, onProgress = () => {} } = {}) => {
  const partial = `${dest}.partial`;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'identity' } });
    if (!res.ok || !res.body) throw new Error(`Download failed with status ${res.status}`);

    const total = Number(res.headers.get('content-length')) || 0;
    const hash = crypto.createHash('sha256');
    let loaded = 0;
    const meter = new Transform({
      transform(chunk, _encoding, done) {
        loaded += chunk.length;
        if (sha256) hash.update(chunk);
        onProgress(loaded, total);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(partial));

    if (total && loaded !== total) throw new Error(`Download incomplete (${loaded} of ${total} bytes)`);
    if (sha256 && hash.digest('hex') !== sha256) throw new Error('Downloaded file failed its checksum');
    await fs.promises.rename(partial, dest);
  } catch (err) {
    await fs.promises.rm(partial, { force: true }).catch(() => {});
    // fetch reports network problems as "fetch failed" and hides the reason in `cause`.
    throw err.cause?.message ? new Error(`${err.message}: ${err.cause.message}`) : err;
  }
};

module.exports = { downloadFile };
