import type { BbcFetchErrorCode, BbcEpisodeSource, BbcMediaResources } from './types';
import { ProxyAgent, fetch as undiciFetch } from 'undici';

const BBC_PAGE_HOSTS = new Set(['www.bbc.co.uk', 'www.bbc.com']);
const TTML_TIMING_PATTERN = /\d{2}:\d{2}:\d{2}[.,]\d{3}/;

// 从环境变量读取代理配置
const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
const proxyAgent = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;

export class BbcEpisodeError extends Error {
  constructor(public readonly code: BbcFetchErrorCode, message: string) {
    super(message);
    this.name = 'BbcEpisodeError';
  }
}

export interface BbcEpisodeAssets {
  source: BbcEpisodeSource;
  resources: BbcMediaResources;
  subtitleContent: string;
}

function parsePageUrl(input: string): { url: URL; slug: string } {
  const url = new URL(input);
  const match = /^\/learningenglish\/english\/features\/([^/]+)\/(ep-\d+)/.exec(url.pathname);
  if (url.protocol !== 'https:' || !BBC_PAGE_HOSTS.has(url.hostname) || !match) {
    throw new BbcEpisodeError('INVALID_URL', 'Enter a valid BBC Learning English episode URL');
  }
  return { url, slug: `${match[1]}-${match[2]}` };
}

async function getResponse(url: string, signal: AbortSignal | undefined, accept: string): Promise<Response> {
  try {
    const options: Parameters<typeof undiciFetch>[1] = {
      headers: {
        Accept: accept,
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: 'https://www.bbc.co.uk/',
      },
      signal,
    };
    if (proxyAgent) {
      options.dispatcher = proxyAgent;
    }
    const response = await undiciFetch(url, options);
    // undici Response 兼容标准 Response，但需要包装
    return response as unknown as Response;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    console.error('[bbc-episode] upstream fetch failed:', url, error);
    throw new BbcEpisodeError('UPSTREAM_FETCH_FAILED', 'Could not reach BBC. Please retry.');
  }
}

function extractPagePid(html: string): string | null {
  const match = html.match(/<div[^>]*class="video"[^>]*data-pid="([a-z0-9]+)"/i)
    || html.match(/<div[^>]*data-pid="([a-z0-9]+)"[^>]*class="video"/i);
  return match?.[1] ?? null;
}

function extractTitle(html: string): string | null {
  const match = html.match(/<img[^>]*data-pid="[a-z0-9]+"[^>]*data-title="([^"]+)"/i)
    || html.match(/<title>([^<]+)<\/title>/i);
  return match?.[1]?.replace(/&amp;/g, '&').replace(/&quot;/g, '"') ?? null;
}

function parsePlaylist(xml: string): { videoPid: string; durationSeconds: number } | null {
  const match = xml.match(/<item[^>]*kind="audio_video"[^>]*identifier="([a-z0-9]+)"[^>]*duration="(\d+)"/i);
  if (!match) return null;
  return { videoPid: match[1], durationSeconds: parseInt(match[2], 10) };
}

function parseMediaselector(json: unknown): { hlsUrl: string; subtitleUrl: string } {
  const media = Array.isArray((json as { media?: unknown[] })?.media) ? (json as { media: unknown[] }).media : [];
  const video = media.find((m) => (m as { kind?: string })?.kind === 'video');
  const captions = media.find((m) => (m as { kind?: string })?.kind === 'captions');

  const hlsUrl = (video as { connection?: Array<{ protocol?: string; transferFormat?: string; href?: string }> })
    ?.connection?.find((c) => c.protocol === 'https' && c.transferFormat === 'hls')?.href
    || (video as { connection?: Array<{ protocol?: string; href?: string }> })
      ?.connection?.find((c) => c.protocol === 'https')?.href;

  const subtitleUrl = (captions as { connection?: Array<{ protocol?: string; href?: string }> })
    ?.connection?.find((c) => c.protocol === 'https')?.href;

  if (!hlsUrl) throw new BbcEpisodeError('VIDEO_UNAVAILABLE', 'No HLS video stream available for this episode');
  if (!subtitleUrl) throw new BbcEpisodeError('ENGLISH_SUBTITLES_UNAVAILABLE', 'No English subtitles available for this episode');

  return { hlsUrl, subtitleUrl };
}

function timeToSeconds(time: string): number {
  const parts = time.replace(',', '.').split(':');
  if (parts.length === 3) {
    return parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2]);
  }
  return parseFloat(time);
}

function formatVttTime(seconds: number): string {
  const h = Math.floor(seconds / 3600).toString().padStart(2, '0');
  const m = Math.floor((seconds % 3600) / 60).toString().padStart(2, '0');
  const s = (seconds % 60).toFixed(3).padStart(6, '0');
  return `${h}:${m}:${s}`;
}

function parseTtmlToVtt(ttml: string): string {
  const cues: Array<{ start: number; end: number; text: string }> = [];
  const pRegex = /<p[^>]*begin="([^"]+)"[^>]*end="([^"]+)"[^>]*>([\s\S]*?)<\/p>/gi;
  let match;

  while ((match = pRegex.exec(ttml)) !== null) {
    const start = timeToSeconds(match[1]);
    const end = timeToSeconds(match[2]);
    const text = match[3].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (text) {
      cues.push({ start, end, text });
    }
  }

  if (cues.length === 0) {
    throw new BbcEpisodeError('ENGLISH_SUBTITLES_UNAVAILABLE', 'Subtitle file is empty or invalid');
  }

  let vtt = 'WEBVTT\n\n';
  cues.forEach((cue, i) => {
    vtt += `${i + 1}\n${formatVttTime(cue.start)} --> ${formatVttTime(cue.end)}\n${cue.text}\n\n`;
  });
  return vtt;
}

export async function fetchBbcEpisodeAssets(input: string, signal?: AbortSignal): Promise<BbcEpisodeAssets> {
  const { url, slug } = parsePageUrl(input);

  // Step 1: 抓取 BBC 页面
  const pageResponse = await getResponse(url.toString(), signal, 'text/html');
  if (pageResponse.status === 404) throw new BbcEpisodeError('EPISODE_NOT_FOUND', 'BBC episode not found');
  if (!pageResponse.ok) {
    throw new BbcEpisodeError('UPSTREAM_FETCH_FAILED', `BBC returned HTTP ${pageResponse.status}. Please retry.`);
  }
  const html = await pageResponse.text();

  const pagePid = extractPagePid(html);
  if (!pagePid) {
    throw new BbcEpisodeError('UPSTREAM_FETCH_FAILED', 'Could not find video PID on BBC page');
  }
  const title = extractTitle(html) || slug;

  // Step 2: 获取播放列表
  const playlistUrl = `https://www.bbc.co.uk/learningenglish/playlist/${pagePid}`;
  const playlistResponse = await getResponse(playlistUrl, signal, 'application/xml');
  if (!playlistResponse.ok) {
    throw new BbcEpisodeError('UPSTREAM_FETCH_FAILED', 'Could not fetch BBC playlist');
  }
  const playlistXml = await playlistResponse.text();
  const playlistInfo = parsePlaylist(playlistXml);
  if (!playlistInfo) {
    throw new BbcEpisodeError('VIDEO_UNAVAILABLE', 'No video found in BBC playlist');
  }

  // Step 3: 调用 mediaselector
  const msUrl = `https://open.live.bbc.co.uk/mediaselector/6/select/version/3.0/mediaset/legacy-pc/cvid/urn:bbc:pips:pid:${playlistInfo.videoPid}/format/json`;
  const msResponse = await getResponse(msUrl, signal, 'application/json');
  if (!msResponse.ok) {
    throw new BbcEpisodeError('UPSTREAM_FETCH_FAILED', 'Could not fetch BBC media selector');
  }
  const msJson = await msResponse.json();
  const { hlsUrl, subtitleUrl } = parseMediaselector(msJson);

  // Step 4: 下载并转换字幕
  const subtitleResponse = await getResponse(subtitleUrl, signal, 'application/xml,text/xml');
  if (!subtitleResponse.ok) {
    throw new BbcEpisodeError('ENGLISH_SUBTITLES_UNAVAILABLE', 'Could not download BBC subtitles');
  }
  const ttml = await subtitleResponse.text();
  if (!TTML_TIMING_PATTERN.test(ttml)) {
    throw new BbcEpisodeError('ENGLISH_SUBTITLES_UNAVAILABLE', 'BBC subtitles are empty or invalid');
  }
  const vttContent = parseTtmlToVtt(ttml);

  signal?.throwIfAborted();

  return {
    source: {
      url: url.toString(),
      pagePid,
      videoPid: playlistInfo.videoPid,
      title,
      durationSeconds: playlistInfo.durationSeconds,
    },
    resources: {
      hlsStreamUrl: hlsUrl,
      subtitleUrl,
    },
    subtitleContent: vttContent,
  };
}
