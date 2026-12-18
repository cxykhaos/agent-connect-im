import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { decode, encode, isSilk } from 'silk-wasm';

function filter(bin, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { encoding: 'buffer', timeout: 90000, maxBuffer: 16 * 1024 ** 2 },
      (error, data) => error ? reject(error) : resolve(data));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function convert(buffer, input, output) {
  const bin = process.env.IM_FFMPEG_BIN || await import('@ffmpeg-installer/ffmpeg')
    .then(module => module.default.path).catch(() => 'ffmpeg');
  return filter(bin, [
    '-v', 'error', '-protocol_whitelist', 'pipe', ...input, '-i', 'pipe:0', '-vn', '-ac', '1', ...output, 'pipe:1'
  ], buffer);
}

async function pcm(buffer) {
  if (isSilk(buffer)) return Buffer.from((await decode(buffer, 16000)).data);
  return convert(buffer, [], ['-t', '61', '-ar', '16000', '-f', 's16le']);
}

const raw = ['-f', 's16le', '-ar', '16000', '-ac', '1'];

export async function voice(buffer, channel) {
  const samples = await pcm(buffer);
  const duration = Math.ceil(samples.length / 32);
  if (duration > 60000 || !duration) throw Error('VOICE_LENGTH');
  if (channel === 'wecom') {
    const data = await convert(samples, raw, ['-ar', '8000', '-c:a', 'libopencore_amrnb', '-f', 'amr']);
    return { buffer: data, filename: 'reply.amr', duration };
  }
  if (channel === 'feishu') {
    const data = await convert(samples, raw, ['-c:a', 'libopus', '-f', 'opus']);
    return { buffer: data, filename: 'reply.opus', duration };
  }
  const data = await encode(samples, 16000);
  return { buffer: Buffer.from(data.data), filename: 'reply.silk', duration };
}

export async function transcribe(buffer, recognize) {
  const samples = await pcm(buffer);
  if (samples.length > 60 * 32000) throw Error('VOICE_LENGTH');
  let text;
  if (process.env.IM_STT_BIN) {
    const wav = await convert(samples, raw, ['-f', 'wav']);
    text = (await filter(process.env.IM_STT_BIN, [], wav)).toString('utf8');
  } else if (recognize) {
    text = await recognize(samples);
  }
  if (!text?.trim()) throw Error('NO_TRANSCRIPT');
  return text.trim();
}

export async function speak(text) {
  if (process.env.IM_TTS_BIN) return filter(process.env.IM_TTS_BIN, [], text);
  if (process.platform === 'darwin') {
    const temp = await mkdtemp(join(tmpdir(), 'im-voice-'));
    try {
      const path = join(temp, 'voice.aiff');
      await filter('/usr/bin/say', ['-o', path, '-v', process.env.IM_SAY_VOICE || 'Tingting'], text);
      return await readFile(path);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  return filter('espeak-ng', ['--stdin', '--stdout', '-v', 'cmn'], text);
}
