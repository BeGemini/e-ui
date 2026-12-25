import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ExerciseFormDialog } from '@/app/components/admin/ExerciseFormDialog';
import { adminFetch } from '@/app/components/admin/admin-client';

jest.mock('@/app/components/admin/admin-client', () => ({
  ...jest.requireActual('@/app/components/admin/admin-client'),
  adminFetch: jest.fn(),
}));

const mockedAdminFetch = adminFetch as jest.MockedFunction<typeof adminFetch>;

afterEach(() => {
  jest.clearAllMocks();
});

it('leaves the COS video backup unchecked and fetches without it by default', async () => {
  mockedAdminFetch.mockResolvedValue({
    ok: true,
    status: 200,
    data: {
      videoUrl: 'https://hls.ted.com/project_masters/1/manifest.m3u8?intro_master_id=2',
      subtitleUrl: 'TED/1-foo_bar/abc.vtt',
      probe: {
        ok: true,
        video: {
          key: 'https://hls.ted.com/project_masters/1/manifest.m3u8?intro_master_id=2',
          ok: true,
          durationSeconds: 600,
        },
        subtitle: { key: 'TED/1-foo_bar/abc.vtt', ok: true, subtitleFormat: 'vtt', totalSentences: 100 },
        warnings: [],
      },
    },
  });
  render(
    <ExerciseFormDialog
      open
      onOpenChange={jest.fn()}
      episodes={[{ value: 'episode-1', label: 'Episode 1' }]}
      onCreated={jest.fn()}
    />
  );

  fireEvent.click(screen.getByRole('tab', { name: 'Fetch TED Talks' }));
  const uploadCheckbox = screen.getByRole('checkbox', { name: 'Upload a backup copy of the video to COS for fallback playback' });
  expect(uploadCheckbox).toHaveAttribute('aria-checked', 'false');
  expect(uploadCheckbox).toBeEnabled();

  fireEvent.change(screen.getByLabelText(/TED Talk URL/), {
    target: { value: 'https://www.ted.com/talks/foo_bar' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Fetch video & subtitles' }));

  await waitFor(() => {
    expect(mockedAdminFetch).toHaveBeenCalledWith('/api/admin/exercises/fetch-ted', {
      method: 'POST',
      body: { url: 'https://www.ted.com/talks/foo_bar', uploadVideoToCos: false },
      signal: expect.any(AbortSignal),
    });
  });
  expect(await screen.findByText('TED media ready')).toBeInTheDocument();
  expect(screen.queryByText(/Fallback \(COS\)/)).not.toBeInTheDocument();
});
