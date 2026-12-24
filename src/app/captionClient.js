import { currentPrompt, tidyCaption } from './captionStyles.js';

const MAX_IMAGE_SIDE = 1024;
// Plenty for 30 tags. Small models often repeat tags until the limit, so a high one wastes time.
const TAG_TOKENS = 300;

const loadConfig = () => {
  const defaults = { baseUrl: '', apiKey: '', modelName: '', maxTokens: 8192, cleanThinking: false };
  try {
    return { ...defaults, ...JSON.parse(window.localStorage.getItem('captionerAdvanced') || '{}') };
  } catch (err) {
    console.error('Failed to load advanced config', err);
    return defaults;
  }
};

// The external endpoint from Advanced settings wins; otherwise the local llama.cpp server.
export const findCaptionServer = async () => {
  const external = (loadConfig().baseUrl || '').trim();
  if (external) return { baseURL: external, external: true };
  const status = await window.electronAPI?.captioner?.getStatus();
  return { baseURL: status?.running ? status.baseURL || '' : '', external: false };
};

export const imageUrl = (path) =>
  window.electronAPI
    ? `local-resource://file?path=${encodeURIComponent(path)}`
    : `/api/image?path=${encodeURIComponent(path)}`;

// Downscales and re-encodes as JPEG: smaller requests, and formats every backend accepts.
const loadImageAsJpeg = async (path, signal) => {
  const res = await fetch(imageUrl(path), { signal });
  if (!res.ok) throw new Error('Failed to load image');
  const bitmap = await createImageBitmap(await res.blob());
  try {
    const scale = Math.min(MAX_IMAGE_SIDE / bitmap.width, MAX_IMAGE_SIDE / bitmap.height, 1);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.9);
  } finally {
    bitmap.close();
  }
};

const fetchModelId = async (baseURL, headers, signal) => {
  const res = await fetch(`${baseURL}/models`, { headers, signal });
  if (!res.ok) throw new Error(`Models request failed (${res.status}): ${(await res.text()) || res.statusText}`);
  const json = await res.json();
  return json?.data?.[0]?.id || json?.[0]?.id || json?.model || 'default';
};

// Turns a chat completion into a caption, or throws if it is not usable as one.
// `partialOk` accepts a cut-off list of tags, without its unfinished last tag.
export const parseCompletion = (raw, { ok, status, statusText, cleanThinking, partialOk = false }) => {
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {
    // handled below
  }
  if (!ok || !json || json.error) {
    const message = json?.error?.message || json?.error || statusText || raw?.slice(0, 300) || 'Unknown error';
    throw new Error(`Caption request failed (${status}): ${message}`);
  }
  const choice = json.choices?.[0];
  const content = choice?.message?.content || choice?.text || '';
  let text = (cleanThinking ? content.replace(/<think>[\s\S]*?<\/think>/gi, '') : content).trim();
  if (choice?.finish_reason === 'length') {
    const partial = /<think>/i.test(text) ? '' : text.replace(/(?:^|[,\n])[^,\n]*$/, '').trim();
    // A truncated sentence looks plausible, so it must not reach a dataset unnoticed.
    if (!partialOk || !partial) {
      throw Object.assign(new Error('Caption was cut off. Raise "Max tokens" in Advanced settings.'), { cutOff: true });
    }
    text = partial;
  }
  if (!text) throw new Error('The model returned an empty caption.');
  return text;
};

// Sends one prompt, with an optional image. Settings and server address are read on every call,
// so a batch follows a restarted server.
export const requestCaption = async (prompt, dataUrl, signal) => {
  const { baseURL } = await findCaptionServer();
  if (!baseURL) throw new Error('The captioning service is not running.');
  const config = loadConfig();
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  const model = config.modelName || (await fetchModelId(baseURL, headers, signal));
  const content = [{ type: 'text', text: prompt.user }];
  if (dataUrl) content.push({ type: 'image_url', image_url: { url: dataUrl } });

  const send = async (maxTokens, partialOk) => {
    const res = await fetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content },
        ],
        max_tokens: maxTokens,
      }),
    });
    const { ok, status, statusText } = res;
    const text = parseCompletion(await res.text(), {
      ok,
      status,
      statusText,
      cleanThinking: config.cleanThinking,
      partialOk,
    });
    return tidyCaption(text, prompt.style);
  };

  const maxTokens = Number(config.maxTokens) || 8192;
  if (prompt.style !== 'tags') return send(maxTokens, false);
  try {
    return await send(Math.min(TAG_TOKENS, maxTokens), true);
  } catch (err) {
    // A thinking model can use up the short limit before its first tag.
    if (!err.cutOff || maxTokens <= TAG_TOKENS) throw err;
    return send(maxTokens, true);
  }
};

// A batch passes the prompt it started with, so that one run never mixes styles.
export const captionImage = async (imagePath, signal, prompt = currentPrompt()) =>
  requestCaption(prompt, await loadImageAsJpeg(imagePath, signal), signal);
