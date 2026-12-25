'use client';

import { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, TriangleAlert } from 'lucide-react';
import { z } from 'zod';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AdminExerciseCreateSchema, AdminExerciseFetchBbcSchema, AdminExerciseFetchTedSchema, AdminExerciseProbeSchema } from '@/lib/validation';
import type {
  AdminExerciseCreateResponse,
  BbcFetchErrorResponse,
  BbcFetchStatus,
  BbcFetchSuccessResponse,
  Difficulty,
  ExerciseProbeResult,
  ProbeIssue,
  TedFetchErrorResponse,
  TedFetchStatus,
  TedFetchSuccessResponse,
} from '@/lib/types';
import { adminFetch, DIFFICULTY_OPTIONS, formatDuration, toFieldErrors, type FieldErrors, type OptionItem } from './admin-client';
import { FormField, OptionSelect } from './FormField';

interface ExerciseFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  episodes: OptionItem[];
  defaultEpisodeId?: string;
  onCreated: () => void;
}

const INHERIT = '__inherit__';

type TedApiResponse = Partial<TedFetchSuccessResponse> & TedFetchErrorResponse;
type BbcApiResponse = Partial<BbcFetchSuccessResponse> & BbcFetchErrorResponse;

function ProbeError({ id, issue }: { id: string; issue?: ProbeIssue }) {
  if (!issue) return null;
  return (
    <Alert id={id} variant="destructive" role="alert">
      <AlertCircle />
      <AlertDescription className="break-all">{issue.message}</AlertDescription>
    </Alert>
  );
}

export function ExerciseFormDialog({ open, onOpenChange, episodes, defaultEpisodeId, onCreated }: ExerciseFormDialogProps) {
  const [episodeId, setEpisodeId] = useState<string | null>(defaultEpisodeId ?? null);
  const [title, setTitle] = useState('');
  const [difficulty, setDifficulty] = useState<string>(INHERIT);
  const [videoUrl, setVideoUrl] = useState('');
  const [subtitleUrl, setSubtitleUrl] = useState('');

  const [probe, setProbe] = useState<ExerciseProbeResult | null>(null);
  const [videoFallbackUrl, setVideoFallbackUrl] = useState('');
  const [warningAcknowledged, setWarningAcknowledged] = useState(false);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState('');

  const [activeTab, setActiveTab] = useState('manual');
  const [tedUrl, setTedUrl] = useState('');
  const [tedUploadVideoToCos, setTedUploadVideoToCos] = useState(false);
  const [tedStatus, setTedStatus] = useState<TedFetchStatus>('idle');
  const [tedError, setTedError] = useState('');
  const tedController = useRef<AbortController | null>(null);
  const tedOperation = useRef(0);

  const [bbcUrl, setBbcUrl] = useState('');
  const [bbcStatus, setBbcStatus] = useState<BbcFetchStatus>('idle');
  const [bbcError, setBbcError] = useState('');
  const bbcController = useRef<AbortController | null>(null);
  const bbcOperation = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      tedOperation.current += 1;
      tedController.current?.abort();
      bbcOperation.current += 1;
      bbcController.current?.abort();
    };
  }, []);

  const invalidateTedFetch = () => {
    tedOperation.current += 1;
    tedController.current?.abort();
    tedController.current = null;
    if (mounted.current) {
      setTedStatus((current) => (current === 'fetching' ? 'idle' : current));
    }
  };

  const invalidateBbcFetch = () => {
    bbcOperation.current += 1;
    bbcController.current?.abort();
    bbcController.current = null;
    if (mounted.current) {
      setBbcStatus((current) => (current === 'fetching' ? 'idle' : current));
    }
  };

  const changeResource = (setter: (value: string) => void) => (value: string) => {
    invalidateTedFetch();
    invalidateBbcFetch();
    setter(value);
    setProbe(null);
    setVideoFallbackUrl('');
    setWarningAcknowledged(false);
  };

  const handleTabChange = (value: string | number) => {
    const nextTab = String(value);
    if (nextTab !== 'ted' && tedStatus === 'fetching') invalidateTedFetch();
    if (nextTab !== 'bbc' && bbcStatus === 'fetching') invalidateBbcFetch();
    setActiveTab(nextTab);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      invalidateTedFetch();
      invalidateBbcFetch();
    }
    onOpenChange(nextOpen);
  };

  const runProbe = async () => {
    setFormError('');
    const check = AdminExerciseProbeSchema.safeParse({ videoUrl, subtitleUrl });
    if (!check.success) {
      setFieldErrors((prev) => ({ ...prev, ...z.flattenError(check.error).fieldErrors }));
      return;
    }
    setFieldErrors((prev) => ({ ...prev, videoUrl: undefined, subtitleUrl: undefined }));
    setProbing(true);
    try {
      const res = await adminFetch<ExerciseProbeResult & { error?: string }>('/api/admin/exercises/probe', {
        method: 'POST',
        body: { videoUrl, subtitleUrl },
      });
      if (!res.ok) {
        setFormError(res.data.error ?? 'Validation request failed');
        return;
      }
      setProbe(res.data);
      setWarningAcknowledged(false);
    } catch {
      setFormError('Network error. Please retry.');
    } finally {
      setProbing(false);
    }
  };

  const fetchTed = async () => {
    if (tedStatus === 'fetching') return;
    setFormError('');
    const check = AdminExerciseFetchTedSchema.safeParse({ url: tedUrl, uploadVideoToCos: tedUploadVideoToCos });
    if (!check.success) {
      setFieldErrors((prev) => ({ ...prev, ...z.flattenError(check.error).fieldErrors }));
      return;
    }

    invalidateTedFetch();
    const operation = tedOperation.current;
    const controller = new AbortController();
    tedController.current = controller;
    setFieldErrors((prev) => ({ ...prev, url: undefined }));
    setTedError('');
    setTedStatus('fetching');

    try {
      const res = await adminFetch<TedApiResponse>('/api/admin/exercises/fetch-ted', {
        method: 'POST',
        body: { url: check.data.url, uploadVideoToCos: check.data.uploadVideoToCos },
        signal: controller.signal,
      });
      if (!mounted.current || operation !== tedOperation.current) return;
      if (!res.ok) {
        setFieldErrors(toFieldErrors(res.data));
        setTedError(res.data.error ?? 'Could not fetch TED media');
        setTedStatus('error');
        return;
      }
      if (
        !res.data.videoUrl ||
        !res.data.subtitleUrl ||
        !res.data.probe?.ok ||
        (check.data.uploadVideoToCos && !res.data.videoFallbackUrl)
      ) {
        setTedError('The server returned incomplete TED media. Please retry.');
        setTedStatus('error');
        return;
      }

      setVideoUrl(res.data.videoUrl);
      setVideoFallbackUrl(res.data.videoFallbackUrl ?? '');
      setSubtitleUrl(res.data.subtitleUrl);
      setProbe(res.data.probe);
      setWarningAcknowledged(false);
      setFieldErrors((prev) => ({ ...prev, videoUrl: undefined, subtitleUrl: undefined, url: undefined }));
      setTedStatus('success');
    } catch (error) {
      if (!mounted.current || operation !== tedOperation.current) return;
      if (error instanceof Error && error.name === 'AbortError') return;
      setTedError('Network error. Please retry.');
      setTedStatus('error');
    } finally {
      if (operation === tedOperation.current) tedController.current = null;
    }
  };

  const fetchBbc = async () => {
    if (bbcStatus === 'fetching') return;
    setFormError('');
    const check = AdminExerciseFetchBbcSchema.safeParse({ url: bbcUrl });
    if (!check.success) {
      setFieldErrors((prev) => ({ ...prev, ...z.flattenError(check.error).fieldErrors }));
      return;
    }

    invalidateBbcFetch();
    const operation = bbcOperation.current;
    const controller = new AbortController();
    bbcController.current = controller;
    setFieldErrors((prev) => ({ ...prev, url: undefined }));
    setBbcError('');
    setBbcStatus('fetching');

    try {
      const res = await adminFetch<BbcApiResponse>('/api/admin/exercises/fetch-bbc', {
        method: 'POST',
        body: { url: check.data.url },
        signal: controller.signal,
      });
      if (!mounted.current || operation !== bbcOperation.current) return;
      if (!res.ok) {
        setFieldErrors(toFieldErrors(res.data));
        setBbcError(res.data.error ?? 'Could not fetch BBC media');
        setBbcStatus('error');
        return;
      }
      if (!res.data.videoUrl || !res.data.videoFallbackUrl || !res.data.subtitleUrl || !res.data.probe?.ok) {
        setBbcError('The server returned incomplete BBC media. Please retry.');
        setBbcStatus('error');
        return;
      }

      setVideoUrl(res.data.videoUrl);
      setVideoFallbackUrl(res.data.videoFallbackUrl);
      setSubtitleUrl(res.data.subtitleUrl);
      setProbe(res.data.probe);
      setWarningAcknowledged(false);
      setFieldErrors((prev) => ({ ...prev, videoUrl: undefined, subtitleUrl: undefined, url: undefined }));
      setBbcStatus('success');
    } catch (error) {
      if (!mounted.current || operation !== bbcOperation.current) return;
      if (error instanceof Error && error.name === 'AbortError') return;
      setBbcError('Network error. Please retry.');
      setBbcStatus('error');
    } finally {
      if (operation === bbcOperation.current) bbcController.current = null;
    }
  };

  const save = async () => {
    setFormError('');
    const payload = {
      episodeId: episodeId ?? '',
      title,
      difficulty: difficulty === INHERIT ? null : (difficulty as Difficulty),
      videoUrl,
      subtitleUrl,
      videoFallbackUrl: videoFallbackUrl || undefined,
    };
    const check = AdminExerciseCreateSchema.safeParse(payload);
    if (!check.success) {
      setFieldErrors(z.flattenError(check.error).fieldErrors);
      return;
    }
    setFieldErrors({});
    setSaving(true);
    try {
      const res = await adminFetch<AdminExerciseCreateResponse & { error?: string; probe?: ExerciseProbeResult }>(
        '/api/admin/exercises',
        { method: 'POST', body: payload }
      );
      if (res.status === 201) {
        onCreated();
        handleOpenChange(false);
        return;
      }
      if (res.status === 422 && res.data.probe) {
        setProbe(res.data.probe);
        setWarningAcknowledged(false);
        setFormError('The resources changed since validation. Please review the errors below.');
        return;
      }
      setFieldErrors(toFieldErrors(res.data));
      setFormError(res.data.error ?? 'Could not create exercise');
    } catch {
      setFormError('Network error. Please retry.');
    } finally {
      setSaving(false);
    }
  };

  const hasWarnings = (probe?.warnings.length ?? 0) > 0;
  const canSave =
    Boolean(probe?.ok) && (!hasWarnings || warningAcknowledged) && !saving && !probing && tedStatus !== 'fetching' && bbcStatus !== 'fetching';

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[90vh] w-[calc(100%-2rem)] overflow-y-auto overflow-x-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>New exercise</DialogTitle>
          <DialogDescription>
            Enter COS paths manually or fetch a TED Talk / BBC episode. Format, sentence count and duration are read automatically.
          </DialogDescription>
        </DialogHeader>

        <form
          className="mt-4 grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave) void save();
          }}
        >
          <FormField id="exercise-episode" label="Episode" required error={fieldErrors.episodeId}>
            {(props) => (
              <OptionSelect {...props} value={episodeId} onChange={setEpisodeId} options={episodes} placeholder="Select an episode" />
            )}
          </FormField>

          <FormField id="exercise-title" label="Title" required error={fieldErrors.title}>
            {(props) => (
              <Input {...props} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="e.g. Full Version" />
            )}
          </FormField>

          <FormField id="exercise-difficulty" label="Difficulty" error={fieldErrors.difficulty}>
            {(props) => (
              <OptionSelect
                {...props}
                value={difficulty}
                onChange={(value) => setDifficulty(value ?? INHERIT)}
                options={[{ value: INHERIT, label: 'Same as series' }, ...DIFFICULTY_OPTIONS]}
                placeholder="Same as series"
              />
            )}
          </FormField>

          <Tabs value={activeTab} onValueChange={handleTabChange} className="w-full">
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="manual">Manual</TabsTrigger>
              <TabsTrigger value="ted">Fetch TED Talks</TabsTrigger>
              <TabsTrigger value="bbc">Fetch BBC</TabsTrigger>
            </TabsList>
            <TabsContent value="manual" className="grid gap-4 pt-4">
              <FormField
                id="exercise-video"
                label="Video"
                required
                error={fieldErrors.videoUrl}
                hint="COS object path (e.g. Show/S01/E01.mp4) or full bucket URL. MP4/M4V/MOV."
              >
                {(props) => (
                  <Input
                    {...props}
                    value={videoUrl}
                    onChange={(event) => changeResource(setVideoUrl)(event.target.value)}
                    autoComplete="off"
                  />
                )}
              </FormField>
              {probe && !probe.video.ok && <ProbeError id="exercise-video-probe" issue={probe.video.error} />}

              <FormField
                id="exercise-subtitle"
                label="Subtitle"
                required
                error={fieldErrors.subtitleUrl}
                hint="COS object path or full bucket URL. SRT/VTT/SSA/ASS, UTF-8."
              >
                {(props) => (
                  <Input
                    {...props}
                    value={subtitleUrl}
                    onChange={(event) => changeResource(setSubtitleUrl)(event.target.value)}
                    autoComplete="off"
                  />
                )}
              </FormField>
              {probe && !probe.subtitle.ok && <ProbeError id="exercise-subtitle-probe" issue={probe.subtitle.error} />}

              <Button type="button" variant="outline" onClick={runProbe} disabled={probing || saving || tedStatus === 'fetching' || bbcStatus === 'fetching'}>
                {probing && <Loader2 className="animate-spin" aria-hidden="true" />}
                {probing ? 'Validating…' : 'Validate resources'}
              </Button>
            </TabsContent>
            <TabsContent value="ted" className="grid gap-4 pt-4">
              <FormField
                id="exercise-ted-url"
                label="TED Talk URL"
                required
                error={fieldErrors.url}
                hint="One public talk page, for example https://www.ted.com/talks/speaker_talk_title"
              >
                {(props) => (
                  <Input
                    {...props}
                    value={tedUrl}
                    onChange={(event) => {
                      invalidateTedFetch();
                      setTedUrl(event.target.value);
                      setTedError('');
                      setTedStatus('idle');
                    }}
                    placeholder="https://www.ted.com/talks/…"
                    autoComplete="off"
                    disabled={saving}
                  />
                )}
              </FormField>
              <div className="flex items-center gap-2">
                <Checkbox
                  id="exercise-ted-upload-to-cos"
                  checked={tedUploadVideoToCos}
                  onCheckedChange={(checked) => {
                    invalidateTedFetch();
                    setTedUploadVideoToCos(checked === true);
                    setTedError('');
                    setTedStatus('idle');
                    setProbe(null);
                    setVideoFallbackUrl('');
                    setWarningAcknowledged(false);
                  }}
                  disabled={saving || tedStatus === 'fetching'}
                />
                <Label htmlFor="exercise-ted-upload-to-cos">Upload a backup copy of the video to COS for fallback playback</Label>
              </div>
              <Button type="button" variant="outline" onClick={fetchTed} disabled={tedStatus === 'fetching' || saving || probing}>
                {tedStatus === 'fetching' && <Loader2 className="animate-spin" aria-hidden="true" />}
                {tedStatus === 'fetching' ? 'Fetching TED Talk…' : tedStatus === 'error' ? 'Retry fetch' : 'Fetch video & subtitles'}
              </Button>

              {tedStatus === 'idle' && (
                <Alert aria-live="polite">
                  <AlertTitle>Ready to fetch</AlertTitle>
                  <AlertDescription>
                    {tedUploadVideoToCos
                      ? 'The video and its English subtitles will be saved to COS. Playback starts from the TED stream and switches to the COS copy if TED times out.'
                      : 'The English subtitles will be saved to COS. Playback uses the TED stream without a COS video backup.'}
                  </AlertDescription>
                </Alert>
              )}
              {tedStatus === 'fetching' && (
                <Alert aria-live="polite" aria-busy="true">
                  <Loader2 className="animate-spin" aria-hidden="true" />
                  <AlertTitle>Fetching TED media</AlertTitle>
                  <AlertDescription>
                    This can take up to 5 minutes. Keep this dialog open.
                  </AlertDescription>
                </Alert>
              )}
              {tedStatus === 'error' && (
                <Alert variant="destructive" role="alert">
                  <AlertCircle />
                  <AlertTitle>Could not fetch TED media</AlertTitle>
                  <AlertDescription className="break-all">{tedError}</AlertDescription>
                </Alert>
              )}
              {tedStatus === 'success' && (
                <Alert aria-live="polite">
                  <CheckCircle2 />
                  <AlertTitle>TED media ready</AlertTitle>
                  <AlertDescription>
                    <span className="block break-all">Video: {videoUrl}</span>
                    {videoFallbackUrl && <span className="block break-all">Fallback (COS): {videoFallbackUrl}</span>}
                    <span className="block break-all">Subtitle: {subtitleUrl}</span>
                  </AlertDescription>
                </Alert>
              )}
            </TabsContent>
            <TabsContent value="bbc" className="grid gap-4 pt-4">
              <FormField
                id="exercise-bbc-url"
                label="BBC Learning English URL"
                required
                error={fieldErrors.url}
                hint="One public episode page, for example https://www.bbc.co.uk/learningenglish/english/features/6-minute-english_2026/ep-261203"
              >
                {(props) => (
                  <Input
                    {...props}
                    value={bbcUrl}
                    onChange={(event) => {
                      invalidateBbcFetch();
                      setBbcUrl(event.target.value);
                      setBbcError('');
                      setBbcStatus('idle');
                    }}
                    placeholder="https://www.bbc.co.uk/learningenglish/…"
                    autoComplete="off"
                    disabled={saving}
                  />
                )}
              </FormField>
              <div className="flex items-center gap-2">
                <Checkbox id="exercise-bbc-upload-to-cos" checked disabled aria-hidden="true" />
                <Label htmlFor="exercise-bbc-upload-to-cos">
                  A backup copy of the video is always uploaded to COS. Playback starts from BBC and switches to the COS copy if BBC times out.
                </Label>
              </div>
              <Button type="button" variant="outline" onClick={fetchBbc} disabled={bbcStatus === 'fetching' || saving || probing}>
                {bbcStatus === 'fetching' && <Loader2 className="animate-spin" aria-hidden="true" />}
                {bbcStatus === 'fetching' ? 'Fetching BBC episode…' : bbcStatus === 'error' ? 'Retry fetch' : 'Fetch video & subtitles'}
              </Button>

              {bbcStatus === 'idle' && (
                <Alert aria-live="polite">
                  <AlertTitle>Ready to fetch</AlertTitle>
                  <AlertDescription>
                    The video and its English subtitles will be saved to COS. Playback starts from the BBC stream and
                    automatically switches to the COS copy if BBC times out.
                  </AlertDescription>
                </Alert>
              )}
              {bbcStatus === 'fetching' && (
                <Alert aria-live="polite" aria-busy="true">
                  <Loader2 className="animate-spin" aria-hidden="true" />
                  <AlertTitle>Fetching BBC media</AlertTitle>
                  <AlertDescription>
                    This can take up to 5 minutes. Keep this dialog open.
                  </AlertDescription>
                </Alert>
              )}
              {bbcStatus === 'error' && (
                <Alert variant="destructive" role="alert">
                  <AlertCircle />
                  <AlertTitle>Could not fetch BBC media</AlertTitle>
                  <AlertDescription className="break-all">{bbcError}</AlertDescription>
                </Alert>
              )}
              {bbcStatus === 'success' && (
                <Alert aria-live="polite">
                  <CheckCircle2 />
                  <AlertTitle>BBC media ready</AlertTitle>
                  <AlertDescription>
                    <span className="block break-all">Video: {videoUrl}</span>
                    <span className="block break-all">Fallback (COS): {videoFallbackUrl}</span>
                    <span className="block break-all">Subtitle: {subtitleUrl}</span>
                  </AlertDescription>
                </Alert>
              )}
            </TabsContent>
          </Tabs>

          {probe?.ok && (
            <Alert aria-live="polite">
              <CheckCircle2 />
              <AlertTitle>Resources validated</AlertTitle>
              <AlertDescription>
                <span className="flex flex-wrap gap-2 pt-1">
                  <Badge variant="secondary">Format: {probe.subtitle.subtitleFormat?.toUpperCase()}</Badge>
                  <Badge variant="secondary">Sentences: {probe.subtitle.totalSentences}</Badge>
                  <Badge variant="secondary">Duration: {formatDuration(probe.video.durationSeconds ?? 0)}</Badge>
                </span>
              </AlertDescription>
            </Alert>
          )}

          {probe?.ok && hasWarnings && (
            <Alert>
              <TriangleAlert />
              <AlertTitle>Please check</AlertTitle>
              <AlertDescription>
                {probe.warnings.map((warning) => (
                  <span key={warning.code} className="block break-all">
                    {warning.message}
                  </span>
                ))}
                <span className="mt-2 flex items-center gap-2">
                  <Checkbox
                    id="exercise-ack-warning"
                    checked={warningAcknowledged}
                    onCheckedChange={(checked) => setWarningAcknowledged(checked === true)}
                  />
                  <Label htmlFor="exercise-ack-warning">I have checked and want to save anyway</Label>
                </span>
              </AlertDescription>
            </Alert>
          )}

          {formError && (
            <Alert variant="destructive" role="alert">
              <AlertCircle />
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          )}

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => handleOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSave}>
              {saving && <Loader2 className="animate-spin" aria-hidden="true" />}
              Save exercise
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
