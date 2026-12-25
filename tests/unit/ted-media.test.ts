/**
 * @jest-environment node
 */
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createReadStream, type ReadStream, type Stats } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { deleteFile, uploadFile } from '@/lib/cos-client';
import { probeExercise } from '@/lib/media-probe';
import { uploadTedTalkAssets } from '@/lib/ted-media';
import type { ExerciseProbeResult } from '@/lib/types';

jest.mock('node:child_process', () => ({ spawn: jest.fn() }));
jest.mock('node:fs', () => ({ createReadStream: jest.fn() }));
jest.mock('node:fs/promises', () => ({ mkdtemp: jest.fn(), rm: jest.fn(), stat: jest.fn() }));
jest.mock('@/lib/cos-client', () => ({ deleteFile: jest.fn(), uploadFile: jest.fn() }));
jest.mock('@/lib/media-probe', () => ({ probeExercise: jest.fn() }));

const assets = {
  source: { url: 'https://www.ted.com/talks/foo_bar', slug: 'foo_bar', tedId: '1', title: 'Foo' },
  resources: {
    hlsStreamUrl: 'https://hls.ted.com/project_masters/1/manifest.m3u8?intro_master_id=2',
    hlsMetadataUrl: 'https://hls.ted.com/project_masters/1/metadata.json?intro_master_id=2',
    englishVttUrl: 'https://hls.ted.com/project_masters/1/subtitles/en.vtt?intro_master_id=2',
  },
  subtitleContent: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n',
};

const probe: ExerciseProbeResult = {
  ok: true,
  video: { key: assets.resources.hlsStreamUrl, ok: true, durationSeconds: 2 },
  subtitle: { key: 'TED/1-foo_bar/abc.vtt', ok: true, subtitleFormat: 'vtt', totalSentences: 1 },
  warnings: [],
};

const mockedSpawn = jest.mocked(spawn);
const mockedCreateReadStream = jest.mocked(createReadStream);
const mockedMkdtemp = jest.mocked(mkdtemp);
const mockedRm = jest.mocked(rm);
const mockedStat = jest.mocked(stat);
const mockedUploadFile = jest.mocked(uploadFile);
const mockedProbeExercise = jest.mocked(probeExercise);

beforeEach(() => {
  jest.clearAllMocks();
  mockedUploadFile.mockResolvedValue('uploaded');
  mockedProbeExercise.mockResolvedValue(probe);
  mockedRm.mockResolvedValue();
});

it('uploads only subtitles and skips ffmpeg when the COS video backup is not selected', async () => {
  const result = await uploadTedTalkAssets(assets);

  expect(mockedSpawn).not.toHaveBeenCalled();
  expect(mockedMkdtemp).not.toHaveBeenCalled();
  expect(mockedCreateReadStream).not.toHaveBeenCalled();
  expect(mockedUploadFile).toHaveBeenCalledTimes(1);
  expect(mockedUploadFile).toHaveBeenCalledWith(
    expect.stringMatching(/^TED\/1-foo_bar\/.+\.vtt$/),
    assets.subtitleContent,
    'text/vtt; charset=utf-8'
  );
  expect(mockedProbeExercise).toHaveBeenCalledWith(assets.resources.hlsStreamUrl, result.subtitleUrl);
  expect(result.videoUrl).toBe(assets.resources.hlsStreamUrl);
  expect(result.videoFallbackUrl).toBeUndefined();
  expect(deleteFile).not.toHaveBeenCalled();
});

it('converts and uploads a COS video backup when selected', async () => {
  mockedSpawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: jest.fn() });
    queueMicrotask(() => child.emit('close', 0));
    return child as unknown as ReturnType<typeof spawn>;
  });
  mockedMkdtemp.mockResolvedValue('/tmp/e-ui-ted-test');
  mockedStat.mockResolvedValue({ isFile: () => true, size: 100 } as Stats);
  mockedCreateReadStream.mockReturnValue('video-stream' as unknown as ReadStream);

  const result = await uploadTedTalkAssets(assets, undefined, true);

  expect(mockedSpawn).toHaveBeenCalledTimes(2);
  expect(mockedUploadFile).toHaveBeenCalledTimes(2);
  expect(mockedUploadFile).toHaveBeenNthCalledWith(
    1,
    result.videoFallbackUrl,
    'video-stream',
    'video/mp4'
  );
  expect(mockedProbeExercise).toHaveBeenCalledWith(result.videoFallbackUrl, result.subtitleUrl);
  expect(result.videoFallbackUrl).toMatch(/^TED\/1-foo_bar\/.+\.mp4$/);
  expect(mockedRm).toHaveBeenCalledWith('/tmp/e-ui-ted-test', { recursive: true, force: true });
});
