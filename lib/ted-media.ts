import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteFile, uploadFile } from './cos-client';
import { probeExercise } from './media-probe';
import type { TedFetchErrorCode, TedFetchSuccessResponse } from './types';
import type { TedTalkAssets } from './ted-talk';

export class TedMediaError extends Error {
  constructor(public readonly code: TedFetchErrorCode, message: string) {
    super(message);
    this.name = 'TedMediaError';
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
        reject(new TedMediaError('FFMPEG_UNAVAILABLE', 'ffmpeg is not installed on the server'));
        return;
      }
      reject(new TedMediaError('MEDIA_CONVERSION_FAILED', 'Could not start video conversion'));
    });
    child.once('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(new TedMediaError('MEDIA_CONVERSION_FAILED', 'Video conversion was cancelled'));
        return;
      }
      resolve({ code, stderr });
    });
  });
}

async function assertFfmpegAvailable(signal?: AbortSignal): Promise<void> {
  const result = await runProcess(['-version'], signal);
  if (result.code !== 0) {
    throw new TedMediaError('FFMPEG_UNAVAILABLE', 'ffmpeg is not available on the server');
  }
}

async function convertToMp4(hlsUrl: string, outputPath: string, signal?: AbortSignal): Promise<void> {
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
      hlsUrl,
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      outputPath,
    ],
    signal
  );
  if (result.code !== 0) {
    console.error('[ted] ffmpeg conversion failed:', result.stderr);
    throw new TedMediaError('MEDIA_CONVERSION_FAILED', 'Could not convert the TED video to MP4');
  }
  const output = await stat(outputPath);
  if (!output.isFile() || output.size === 0) {
    throw new TedMediaError('MEDIA_CONVERSION_FAILED', 'The converted TED video is empty');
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
 * Uploads subtitles to COS and optionally adds an MP4 video backup.
 * The returned `videoUrl` stays TED's HLS stream as the primary playback
 * source; `videoFallbackUrl` is present when the player can fall back to COS.
 */
export async function uploadTedTalkAssets(
  { source, resources, subtitleContent }: TedTalkAssets,
  signal?: AbortSignal,
  uploadVideoToCos = false
): Promise<TedFetchSuccessResponse> {
  const prefix = `TED/${safePart(source.tedId, 'talk')}-${safePart(source.slug, 'talk')}/${randomUUID()}`;
  const subtitleUrl = `${prefix}.vtt`;
  const videoUrl = resources.hlsStreamUrl;
  const uploadedKeys: string[] = [];
  let temporaryDirectory: string | null = null;
  let videoFallbackUrl: string | undefined;

  try {
    if (uploadVideoToCos) {
      await assertFfmpegAvailable(signal);
      temporaryDirectory = await mkdtemp(join(tmpdir(), 'e-ui-ted-'));
      videoFallbackUrl = `${prefix}.mp4`;
      await convertToMp4(resources.hlsStreamUrl, join(temporaryDirectory, 'talk.mp4'), signal);
    }

    signal?.throwIfAborted();
    try {
      if (videoFallbackUrl && temporaryDirectory) {
        await uploadFile(videoFallbackUrl, createReadStream(join(temporaryDirectory, 'talk.mp4')), 'video/mp4');
        uploadedKeys.push(videoFallbackUrl);
      }
      await uploadFile(subtitleUrl, subtitleContent, 'text/vtt; charset=utf-8');
      uploadedKeys.push(subtitleUrl);
    } catch {
      throw new TedMediaError('STORAGE_UPLOAD_FAILED', 'Could not save TED media to cloud storage');
    }

    signal?.throwIfAborted();
    let probe: TedFetchSuccessResponse['probe'];
    try {
      probe = await probeExercise(videoFallbackUrl ?? videoUrl, subtitleUrl);
    } catch {
      throw new TedMediaError('RESOURCE_VALIDATION_FAILED', 'Could not validate TED media');
    }
    if (!probe.ok || probe.subtitle.subtitleFormat !== 'vtt' || (probe.subtitle.totalSentences ?? 0) === 0) {
      throw new TedMediaError('RESOURCE_VALIDATION_FAILED', 'The TED media did not pass validation');
    }
    signal?.throwIfAborted();
    return { videoUrl, videoFallbackUrl, subtitleUrl, probe };
  } catch (error) {
    await Promise.allSettled(uploadedKeys.map((key) => deleteFile(key)));
    throw error;
  } finally {
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
