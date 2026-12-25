import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteFile, uploadFile } from './cos-client';
import { probeExercise } from './media-probe';
import type { BbcFetchErrorCode, BbcFetchSuccessResponse } from './types';
import type { BbcEpisodeAssets } from './bbc-talk';

export class BbcMediaError extends Error {
  constructor(public readonly code: BbcFetchErrorCode, message: string) {
    super(message);
    this.name = 'BbcMediaError';
  }
}

interface ProcessResult {
  code: number | null;
  stderr: string;
}

function runProcess(args: string[], signal?: AbortSignal): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-16_000);
    });
    child.once('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new BbcMediaError('FFMPEG_UNAVAILABLE', 'ffmpeg is not installed on the server'));
        return;
      }
      reject(new BbcMediaError('MEDIA_CONVERSION_FAILED', 'Could not start video conversion'));
    });
    child.once('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(new BbcMediaError('MEDIA_CONVERSION_FAILED', 'Video conversion was cancelled'));
        return;
      }
      resolve({ code, stderr });
    });
  });
}

async function assertFfmpegAvailable(signal?: AbortSignal): Promise<void> {
  const result = await runProcess(['-version'], signal);
  if (result.code !== 0) {
    throw new BbcMediaError('FFMPEG_UNAVAILABLE', 'ffmpeg is not available on the server');
  }
}

async function fetchText(url: string, signal?: AbortSignal): Promise<string> {
  const { ProxyAgent, fetch: undiciFetch } = await import('undici');
  const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
  const options: Parameters<typeof undiciFetch>[1] = {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal,
  };
  if (proxyUrl) {
    options.dispatcher = new ProxyAgent(proxyUrl);
  }
  const res = await undiciFetch(url, options);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/**
 * 从 HLS master playlist 中选取最高分辨率的 variant playlist URL。
 * 如果已经是 variant playlist（不含 master 标签），直接返回原 URL。
 */
async function pickHighestQualityVariant(masterUrl: string, signal?: AbortSignal): Promise<string> {
  try {
    const playlist = await fetchText(masterUrl, signal);
    // 如果包含 EXT-X-STREAM-INF，说明是 master playlist
    if (!playlist.includes('#EXT-X-STREAM-INF')) {
      return masterUrl;
    }

    const lines = playlist.split('\n').map(l => l.trim());
    let bestBandwidth = 0;
    let bestUrl: string | null = null;

    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
        const bandwidthMatch = lines[i].match(/BANDWIDTH=(\d+)/);
        const bandwidth = bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : 0;
        // 下一行是 variant playlist URL
        const urlLine = lines[i + 1];
        if (urlLine && !urlLine.startsWith('#') && bandwidth > bestBandwidth) {
          bestBandwidth = bandwidth;
          bestUrl = new URL(urlLine, masterUrl).toString();
        }
      }
    }

    if (bestUrl) {
      console.log(`[bbc] Selected highest quality: ${bestBandwidth}bps - ${bestUrl.substring(0, 80)}...`);
      return bestUrl;
    }
    return masterUrl;
  } catch (error) {
    console.warn('[bbc] Failed to parse HLS playlist, using original URL:', error);
    return masterUrl;
  }
}

async function convertToMp4(hlsUrl: string, outputPath: string, signal?: AbortSignal): Promise<void> {
  // 先选取最高清晰度的 variant playlist
  const variantUrl = await pickHighestQualityVariant(hlsUrl, signal);

  const result = await runProcess(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-protocol_whitelist',
      'file,http,https,tcp,tls,crypto',
      '-i',
      variantUrl,
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      outputPath,
    ],
    signal
  );
  if (result.code !== 0) {
    console.error('[bbc] ffmpeg conversion failed:', result.stderr);
    throw new BbcMediaError('MEDIA_CONVERSION_FAILED', 'Could not convert the BBC video to MP4');
  }
  const output = await stat(outputPath);
  if (!output.isFile() || output.size === 0) {
    throw new BbcMediaError('MEDIA_CONVERSION_FAILED', 'The converted BBC video is empty');
  }
}

function safePart(value: string, fallback: string): string {
  const normalized = value
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  return normalized || fallback;
}

/**
 * Uploads the episode's video (converted to MP4) and subtitles to COS.
 * The returned `videoUrl` stays BBC's HLS stream as the primary playback
 * source; `videoFallbackUrl` is the COS copy the player falls back to when
 * the BBC stream fails (e.g. network timeouts).
 */
export async function uploadBbcEpisodeAssets(
  { source, resources, subtitleContent }: BbcEpisodeAssets,
  signal?: AbortSignal
): Promise<BbcFetchSuccessResponse> {
  await assertFfmpegAvailable(signal);
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'e-ui-bbc-'));
  const outputPath = join(temporaryDirectory, 'episode.mp4');
  const prefix = `BBC/${safePart(source.videoPid, 'episode')}-${safePart(source.title, 'episode')}/${randomUUID()}`;
  const subtitleUrl = `${prefix}.vtt`;
  const videoFallbackUrl = `${prefix}.mp4`;
  const videoUrl = resources.hlsStreamUrl;
  const uploadedKeys: string[] = [];

  try {
    await convertToMp4(resources.hlsStreamUrl, outputPath, signal);
    signal?.throwIfAborted();
    try {
      await uploadFile(videoFallbackUrl, createReadStream(outputPath), 'video/mp4');
      uploadedKeys.push(videoFallbackUrl);
      await uploadFile(subtitleUrl, subtitleContent, 'text/vtt; charset=utf-8');
      uploadedKeys.push(subtitleUrl);
    } catch {
      throw new BbcMediaError('STORAGE_UPLOAD_FAILED', 'Could not save BBC media to cloud storage');
    }

    signal?.throwIfAborted();
    let probe: BbcFetchSuccessResponse['probe'];
    try {
      probe = await probeExercise(videoFallbackUrl, subtitleUrl);
    } catch {
      throw new BbcMediaError('RESOURCE_VALIDATION_FAILED', 'Could not validate the uploaded BBC media');
    }
    if (!probe.ok || probe.subtitle.subtitleFormat !== 'vtt' || (probe.subtitle.totalSentences ?? 0) === 0) {
      throw new BbcMediaError('RESOURCE_VALIDATION_FAILED', 'The uploaded BBC media did not pass validation');
    }
    signal?.throwIfAborted();
    return { videoUrl, videoFallbackUrl, subtitleUrl, probe };
  } catch (error) {
    await Promise.allSettled(uploadedKeys.map((key) => deleteFile(key)));
    throw error;
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
