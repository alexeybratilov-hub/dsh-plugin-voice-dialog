#!/usr/bin/env node
// Reliable downloads for the voice-dialog speech models.
// Node fetch was much faster than curl -4 here; supports Range resume and retries.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const engine = path.resolve(here, '..', 'engine');
const models = path.join(engine, 'models');
const tempRoot = process.env.TEMP || process.env.TMP || path.join(os.homedir(), 'AppData', 'Local', 'Temp');
const temp = path.join(tempRoot, 'voice-dialog-models');
fs.mkdirSync(temp, { recursive: true });
fs.mkdirSync(models, { recursive: true });
fs.mkdirSync(path.join(models, 'vad'), { recursive: true });
fs.mkdirSync(path.join(models, 'english'), { recursive: true });

const assets = [
  { name: 'sherpa-onnx-win', size: 32180449, target: path.join(temp, 'sherpa-onnx-win.tar.bz2'), url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-v2.0.3-win-x64-shared-MT-Release.tar.bz2' },
  { name: 'whisper-small', size: 639387718, target: path.join(temp, 'whisper-small.tar.bz2'), url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-small.tar.bz2' },
  { name: 'streaming-ru', size: 24110855, target: path.join(temp, 'streaming-ru.tar.bz2'), url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-small-ru-vosk-int8-2025-08-16.tar.bz2' },
  { name: 'silero-vad', target: path.join(models, 'vad', 'silero_vad.onnx'), url: 'https://github.com/snakers4/silero-vad/raw/master/src/silero_vad/data/silero_vad.onnx' },
  { name: 'cmudict', target: path.join(models, 'english', 'cmudict.dict'), url: 'https://raw.githubusercontent.com/cmusphinx/cmudict/master/cmudict.dict' },
];

const only = process.argv.slice(2);
const selected = only.length ? assets.filter(a => only.some(o => a.name.includes(o))) : assets;

function fmt(n) { return (n / 1048576).toFixed(1); }

async function download(item) {
  const target = item.target;
  const part = target + '.part';
  if (fs.existsSync(target) && (!item.size || fs.statSync(target).size === item.size)) {
    console.log('[skip] ' + item.name + ' already complete (' + fmt(fs.statSync(target).size) + ' MB)');
    return;
  }
  let attempt = 0;
  for (;;) {
    attempt++;
    let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    let stream = null;
    try {
      const headers = { 'User-Agent': 'dsh-voice-dialog-setup/1.0' };
      if (have > 0) headers.Range = 'bytes=' + have + '-';
      console.log('[fetch] ' + item.name + ' attempt ' + attempt + ' from byte ' + have);
      const res = await fetch(item.url, { headers, redirect: 'follow' });
      if (res.status !== 200 && res.status !== 206) throw new Error('HTTP ' + res.status + ' ' + res.statusText);
      let append = false;
      if (have > 0) {
        if (res.status === 206) append = true;
        else { have = 0; }
      }
      if (!res.body) throw new Error('empty response body');
      let total = item.size || Number(res.headers.get('content-length') || 0) + (append ? have : 0);
      stream = fs.createWriteStream(part, { flags: append ? 'a' : 'w' });
      const startedAt = Date.now();
      let gotThisRun = 0;
      let lastLog = 0;
      for await (const chunk of res.body) {
        if (!stream.write(chunk)) await once(stream, 'drain');
        have += chunk.length;
        gotThisRun += chunk.length;
        const now = Date.now();
        if (now - lastLog >= 5000) {
          lastLog = now;
          const secs = Math.max(0.001, (now - startedAt) / 1000);
          const pct = total ? ((have / total) * 100).toFixed(1) + '%' : '?';
          console.log('[progress] ' + item.name + ' ' + pct + ' ' + fmt(have) + ' MB' + (total ? ' / ' + fmt(total) + ' MB' : '') + ' ' + (gotThisRun / 1048576 / secs).toFixed(2) + ' MB/s');
        }
      }
      stream.end();
      await once(stream, 'finish');
      stream = null;
      const finalSize = fs.statSync(part).size;
      if (item.size && finalSize !== item.size) throw new Error('size mismatch: ' + finalSize + ' != ' + item.size);
      if (!item.size && finalSize === 0) throw new Error('empty download');
      fs.renameSync(part, target);
      console.log('[done] ' + item.name + ' ' + fmt(finalSize) + ' MB');
      return;
    } catch (error) {
      if (stream) { try { stream.destroy(); } catch {} }
      console.log('[error] ' + item.name + ' attempt ' + attempt + ': ' + (error && error.message ? error.message : error));
      if (attempt >= 8) throw error;
      const delay = Math.min(30000, 2000 * attempt);
      console.log('[retry] ' + item.name + ' in ' + (delay / 1000) + 's');
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

console.log('[start] temp=' + temp);
for (const item of selected) await download(item);
console.log('[all done] ' + selected.length + ' asset(s) ready');
