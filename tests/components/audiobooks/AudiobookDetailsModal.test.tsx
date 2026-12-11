/**
 * Component: Audiobook Details Modal Tests
 * Documentation: documentation/frontend/components.md
 */

// @vitest-environment jsdom

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { textNodesEqualTo } from '../../helpers/stray-text';

const useAuthMock = vi.hoisted(() => vi.fn());
const useAudiobookDetailsMock = vi.hoisted(() => vi.fn());
const useEbookStatusMock = vi.hoisted(() => vi.fn());
const createRequestMock = vi.hoisted(() => vi.fn());
const revalidateEbookStatusMock = vi.hoisted(() => vi.fn());
// What the mocked search modal hands to onSuccess when its success button is clicked
const modalOutcome = vi.hoisted(() => ({ value: undefined as { needsApproval?: boolean } | undefined }));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => useAuthMock(),
}));

vi.mock('@/contexts/PreferencesContext', () => ({
  usePreferences: () => ({ squareCovers: false, setSquareCovers: vi.fn(), cardSize: 5, setCardSize: vi.fn() }),
}));

vi.mock('@/lib/hooks/useAudiobooks', () => ({
  useAudiobookDetails: (asin: string | null) => useAudiobookDetailsMock(asin),
}));

vi.mock('@/lib/hooks/useRequests', () => ({
  useCreateRequest: () => ({ createRequest: createRequestMock, isLoading: false }),
  useEbookStatus: () => useEbookStatusMock(),
  useDownloadStatus: () => ({ downloadAvailable: false, requestId: null }),
}));

vi.mock('@/components/requests/InteractiveTorrentSearchModal', () => ({
  InteractiveTorrentSearchModal: ({ isOpen, requestId, searchMode, onSuccess }: {
    isOpen: boolean;
    requestId?: string;
    searchMode?: string;
    onSuccess?: (outcome?: { needsApproval?: boolean }) => void;
  }) => (
    <div
      data-testid="interactive-modal"
      data-open={String(isOpen)}
      data-request-id={requestId ?? ''}
      data-search-mode={searchMode ?? 'audiobook'}
    >
      <button type="button" data-testid="interactive-modal-success" onClick={() => onSuccess?.(modalOutcome.value)} />
    </div>
  ),
}));

vi.mock('next/image', () => ({
  __esModule: true,
  default: (props: any) => <img {...props} />,
}));

const audiobookDetails = {
  asin: 'ASIN123',
  title: 'Detail Book',
  author: 'Detail Author',
  description: 'Summary',
  rating: 4.2,
  durationMinutes: 320,
  releaseDate: '2023-01-01',
  genres: ['Fantasy'],
};

describe('AudiobookDetailsModal', () => {
  beforeEach(() => {
    useAuthMock.mockReturnValue({ user: { id: 'user-1', username: 'user' } });
    useAudiobookDetailsMock.mockReturnValue({
      audiobook: audiobookDetails,
      isLoading: false,
      error: null,
    });
    useEbookStatusMock.mockReturnValue({
      ebookStatus: null,
      revalidate: revalidateEbookStatusMock,
    });
    createRequestMock.mockReset();
    revalidateEbookStatusMock.mockReset();
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders audiobook details and closes when requested', async () => {
    const onClose = vi.fn();
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={onClose}
      />
    );

    await act(async () => {});
    expect(screen.getByText('Detail Book')).toBeInTheDocument();
    expect(document.body.style.overflow).toBe('hidden');

    // Both mobile and desktop close buttons exist, click the first one
    const closeButtons = screen.getAllByRole('button', { name: 'Close' });
    fireEvent.click(closeButtons[0]);
    expect(onClose).toHaveBeenCalled();
  });

  it('renders the trimmed summary in its own scroll box', async () => {
    useAudiobookDetailsMock.mockReturnValue({
      audiobook: { ...audiobookDetails, description: '  First paragraph.\n\nSecond paragraph.  ' },
      isLoading: false,
      error: null,
    });
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(<AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} />);
    await act(async () => {});

    expect(screen.getByRole('heading', { name: 'Summary' })).toBeInTheDocument();
    const box = screen.getByTestId('book-summary-scroll');
    expect(box.querySelector('p')?.textContent).toBe('First paragraph.\n\nSecond paragraph.');
  });

  it('keeps the summary inside a shrinkable column of the modal scroll area (so the card cannot grow)', async () => {
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(<AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} />);
    await act(async () => {});

    // BookSummary's wrapper must be a direct flex item of a min-h-0 column inside the flex scroll area;
    // without min-h-0 the column refuses to shrink and the whole modal scrolls again.
    const column = screen.getByTestId('book-summary').parentElement!;
    expect(column).toHaveClass('flex', 'flex-col', 'min-h-0');
    expect(column.parentElement).toHaveClass('overflow-y-auto', 'flex', 'flex-col');
  });

  it('omits the summary section when the description is only whitespace', async () => {
    useAudiobookDetailsMock.mockReturnValue({
      audiobook: { ...audiobookDetails, description: ' \n\n  ' },
      isLoading: false,
      error: null,
    });
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(<AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} />);
    await act(async () => {});

    expect(screen.getByText('Detail Book')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Summary' })).toBeNull();
    expect(screen.queryByTestId('book-summary-scroll')).toBeNull();
  });

  it('creates requests and auto-closes after success', async () => {
    vi.useFakeTimers();
    createRequestMock.mockResolvedValueOnce(undefined);
    const onClose = vi.fn();
    const onRequestSuccess = vi.fn();
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={onClose}
        onRequestSuccess={onRequestSuccess}
      />
    );

    await act(async () => {});
    const requestButton = screen.getByRole('button', { name: 'Submit Request' });
    fireEvent.click(requestButton);

    const requestPromise = createRequestMock.mock.results[0]?.value;
    await act(async () => {
      await requestPromise;
    });

    expect(onRequestSuccess).toHaveBeenCalled();
    expect(screen.getByText(/Audiobook request created!/)).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(onClose).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('creates audiobook and EPUB requests when Both is selected', async () => {
    vi.useFakeTimers();
    useEbookStatusMock.mockReturnValue({
      ebookStatus: {
        ebookSourcesEnabled: true,
        hasActiveEbookRequest: false,
        existingEbookStatus: null,
        existingEbookRequestId: null,
        ebookAvailable: false,
        audiobookAvailable: false,
        hasActiveAudiobookRequest: false,
        existingAudiobookStatus: null,
      },
      revalidate: revalidateEbookStatusMock,
    });
    createRequestMock.mockResolvedValue(undefined);
    const onClose = vi.fn();
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={onClose}
      />
    );

    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Both formats' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit Request' }));
    });

    expect(createRequestMock).toHaveBeenNthCalledWith(1, audiobookDetails, { mediaType: 'audiobook' });
    expect(createRequestMock).toHaveBeenNthCalledWith(2, audiobookDetails, { mediaType: 'epub' });
    expect(screen.getByText(/Audiobook and EPUB request created!/)).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(onClose).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('copies the ASIN to the clipboard', async () => {
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={vi.fn()}
      />
    );

    await act(async () => {});
    const asinButton = screen.getByText('ASIN123');
    await act(async () => {
      fireEvent.click(asinButton.closest('button') as HTMLButtonElement);
    });

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('ASIN123');
  });

  it('shows an error state when details fail to load', async () => {
    useAudiobookDetailsMock.mockReturnValue({
      audiobook: null,
      isLoading: false,
      error: 'boom',
    });
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={vi.fn()}
      />
    );

    await act(async () => {});
    expect(screen.getByText('Failed to load details')).toBeInTheDocument();
  });

  it('shows availability state and hides interactive search when available', async () => {
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={vi.fn()}
        isAvailable={true}
      />
    );

    await act(async () => {});
    // Status badge and button both show "In Your Library"
    expect(screen.getAllByText('In Your Library').length).toBeGreaterThan(0);
    expect(screen.queryByTitle('Interactive Search')).toBeNull();
  });

  describe('a downloaded request reads "Downloaded" (#298)', () => {
    const spinners = () => document.body.querySelectorAll('.animate-spin').length;

    it('from search/home/author views (isAvailable false): Downloaded, no Processing, no spinner', async () => {
      const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

      render(
        <AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} requestStatus="downloaded" isAvailable={false} />
      );

      await act(async () => {});
      expect(screen.getAllByText('Downloaded').length).toBeGreaterThan(0);
      expect(screen.queryByText('Processing')).toBeNull();
      expect(spinners()).toBe(0);
      expect(screen.queryByRole('button', { name: 'Request Audiobook' })).toBeNull();
      // Interactive Search stays as it was for this view
      expect(screen.getByTitle('Interactive Search')).toBeInTheDocument();
    });

    it('from a request card (isAvailable true): Downloaded, not In Your Library', async () => {
      const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

      render(
        <AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} requestStatus="downloaded" isAvailable={true} />
      );

      await act(async () => {});
      expect(screen.getAllByText('Downloaded').length).toBeGreaterThan(0);
      expect(screen.queryByText('In Your Library')).toBeNull();
      // Interactive Search stays hidden for this view, as before
      expect(screen.queryByTitle('Interactive Search')).toBeNull();
    });

    it('an available request still reads In Your Library', async () => {
      const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

      render(
        <AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} requestStatus="available" isAvailable={true} />
      );

      await act(async () => {});
      expect(screen.getAllByText('In Your Library').length).toBeGreaterThan(0);
      expect(screen.queryByText('Downloaded')).toBeNull();
    });

    it('a downloading request still shows Processing with a spinner', async () => {
      const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

      render(
        <AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} requestStatus="downloading" isAvailable={false} />
      );

      await act(async () => {});
      expect(screen.getAllByText('Processing').length).toBeGreaterThan(0);
      expect(spinners()).toBeGreaterThan(0);
    });
  });

  it('shows pending approval status with requester name', async () => {
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={vi.fn()}
        isRequested={true}
        requestStatus="awaiting_approval"
        requestedByUsername="alice"
      />
    );

    await act(async () => {});
    expect(screen.getByRole('button', { name: /Pending Approval \(alice\)/ })).toBeDisabled();
  });

  it('shows request button for denied status (allows re-request)', async () => {
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={vi.fn()}
        isRequested={true}
        requestStatus="denied"
      />
    );

    await act(async () => {});
    // Denied status allows re-requesting.
    expect(screen.getByRole('button', { name: 'Submit Request' })).toBeInTheDocument();
  });

  it('does not show rating badge when rating is zero', async () => {
    useAudiobookDetailsMock.mockReturnValue({
      audiobook: { ...audiobookDetails, rating: 0 },
      isLoading: false,
      error: null,
    });
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={vi.fn()}
      />
    );

    await act(async () => {});
    // Rating badge is not shown when rating is 0, and no bare "0" leaks out of the guard
    expect(screen.queryByText('0.0')).toBeNull();
    expect(textNodesEqualTo(document.body, '0')).toHaveLength(0);
  });

  it('shows the rating badge for a positive rating', async () => {
    useAudiobookDetailsMock.mockReturnValue({
      audiobook: { ...audiobookDetails, rating: 4.5 },
      isLoading: false,
      error: null,
    });
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(<AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} />);

    await act(async () => {});
    expect(screen.getByText('4.5')).toBeInTheDocument();
  });

  it('renders no duration and no stray "0" when durationMinutes is 0', async () => {
    useAudiobookDetailsMock.mockReturnValue({
      audiobook: { ...audiobookDetails, durationMinutes: 0 },
      isLoading: false,
      error: null,
    });
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(<AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} />);

    await act(async () => {});
    expect(screen.queryByText(/\d+h \d+m/)).toBeNull();
    expect(textNodesEqualTo(document.body, '0')).toHaveLength(0);
  });

  it('opens interactive search when requested', async () => {
    useAuthMock.mockReturnValue({ user: { id: 'admin-1', username: 'admin', role: 'admin' } });
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={vi.fn()}
      />
    );

    await act(async () => {});

    expect(screen.queryByTestId('interactive-modal')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Interactive Search' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Admin' }));
    fireEvent.click(screen.getByRole('button', { name: 'Interactive Search' }));

    expect(screen.getByTestId('interactive-modal')).toHaveAttribute('data-open', 'true');
  });

  it('keeps the personal ignore control available to non-admin users', async () => {
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={vi.fn()}
      />
    );

    await act(async () => {});

    expect(screen.getByRole('button', { name: 'Ignore from Auto-Requests' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Admin' })).toBeNull();
    expect(screen.queryByText('Admin tools')).toBeNull();
  });

  it('scrolls the request footer on mobile and keeps it fully exposed on larger screens', async () => {
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(<AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} />);
    await act(async () => {});

    const footer = screen.getByText('Format').closest('.sticky');
    expect(footer).toBeInTheDocument();
    expect(footer).toHaveClass('max-h-[70dvh]', 'overflow-y-auto', 'sm:max-h-none', 'sm:overflow-visible');
    expect(screen.getByText('Format')).toHaveClass('uppercase', 'text-gray-500');
    expect(screen.getByText("Choose the format you'd like.")).toHaveClass('dark:text-gray-200');
    expect(screen.queryByText("Can't find what you're looking for?")).toBeNull();
  });

  it('shows request error and clears it after timeout', async () => {
    vi.useFakeTimers();
    createRequestMock.mockRejectedValueOnce(new Error('Request failed'));
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={vi.fn()}
      />
    );

    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Submit Request' }));

    const requestPromise = createRequestMock.mock.results[0]?.value;
    await act(async () => {
      try {
        await requestPromise;
      } catch {
        // Expected for this test.
      }
    });

    expect(screen.getByText('Request failed')).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    expect(screen.queryByText('Request failed')).toBeNull();
  });

  it('reveals admin tools from the sticky footer when opened from a pending request', async () => {
    useAuthMock.mockReturnValue({ user: { id: 'admin-1', username: 'admin', role: 'admin' } });
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(
      <AudiobookDetailsModal
        asin="ASIN123"
        isOpen={true}
        onClose={vi.fn()}
        requestStatus="pending"
        isAvailable={false}
      />
    );

    await act(async () => {});

    const statusPill = screen.getByRole('button', { name: 'Requested' });
    expect(statusPill).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Interactive Search' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Manual Import' })).toBeNull();

    const adminButton = screen.getByRole('button', { name: 'Admin' });
    expect(adminButton).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(adminButton);

    expect(adminButton).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Interactive Search' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Manual Import' })).toBeInTheDocument();
  });

  it('does not show a Read more toggle for a short summary', async () => {
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

    render(<AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} />);

    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Read more' })).not.toBeInTheDocument();
  });

  it('expands and collapses a long summary via Read more/Show less', async () => {
    // jsdom doesn't do real layout, so scrollHeight/clientHeight are 0 by
    // default. Stub them to simulate a clamped paragraph that overflows.
    const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');
    const clientHeightDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');
    Object.defineProperty(Element.prototype, 'scrollHeight', { configurable: true, value: 200 });
    Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, value: 80 });

    try {
      useAudiobookDetailsMock.mockReturnValue({
        audiobook: { ...audiobookDetails, description: 'A'.repeat(400) },
        isLoading: false,
        error: null,
      });
      const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

      render(<AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} />);

      await act(async () => {});
      const readMore = screen.getByRole('button', { name: 'Read more' });
      fireEvent.click(readMore);

      expect(screen.getByRole('button', { name: 'Show less' })).toBeInTheDocument();
    } finally {
      if (scrollHeightDescriptor) Object.defineProperty(Element.prototype, 'scrollHeight', scrollHeightDescriptor);
      if (clientHeightDescriptor) Object.defineProperty(Element.prototype, 'clientHeight', clientHeightDescriptor);
    }
  });

  describe('Interactive Search routing (advance vs. create)', () => {
    const openInteractiveAndReadForwardedRequestId = async (props: {
      user: { id: string; username: string; role?: string };
      requestStatus?: string | null;
      requestId?: string | null;
      requestedByUserId?: string | null;
      audiobookStatus?: string | null;
      audiobookRequestId?: string | null;
      audiobookRequestedByUserId?: string | null;
    }) => {
      useAuthMock.mockReturnValue({ user: props.user });
      useEbookStatusMock.mockReturnValue({
        ebookStatus: {
          ebookSourcesEnabled: true,
          hasActiveEbookRequest: false,
          existingEbookStatus: null,
          existingEbookRequestId: null,
          ebookAvailable: false,
          audiobookAvailable: false,
          hasActiveAudiobookRequest: true,
          existingAudiobookStatus: props.audiobookStatus ?? props.requestStatus ?? null,
          existingAudiobookRequestId: props.audiobookRequestId ?? props.requestId ?? null,
          existingAudiobookRequestedByUserId:
            props.audiobookRequestedByUserId ?? props.requestedByUserId ?? null,
        },
        revalidate: revalidateEbookStatusMock,
      });
      const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

      render(
        <AudiobookDetailsModal
          asin="ASIN123"
          isOpen={true}
          onClose={vi.fn()}
          requestStatus={props.requestStatus ?? null}
        />
      );

      await act(async () => {});
      const adminButton = screen.queryByRole('button', { name: 'Admin' });
      if (!adminButton) return '';
      fireEvent.click(adminButton);
      fireEvent.click(screen.getByRole('button', { name: 'Interactive Search' }));
      const modal = screen.getByTestId('interactive-modal');
      return modal.getAttribute('data-request-id') ?? '';
    };

    it.each(['pending', 'failed', 'awaiting_search', 'awaiting_release'])(
      'forwards requestId when own user has an advanceable %s request',
      async (status) => {
        const forwarded = await openInteractiveAndReadForwardedRequestId({
          user: { id: 'user-1', username: 'u', role: 'admin' },
          requestStatus: status,
          requestId: 'req-advance',
          requestedByUserId: 'user-1',
        });
        expect(forwarded).toBe('req-advance');
      }
    );

    it.each(['awaiting_approval', 'searching', 'downloading', 'processing', 'denied'])(
      'does NOT forward requestId when own status is %s (blocked / non-advanceable)',
      async (status) => {
        const forwarded = await openInteractiveAndReadForwardedRequestId({
          user: { id: 'user-1', username: 'u', role: 'admin' },
          requestStatus: status,
          requestId: 'req-x',
          requestedByUserId: 'user-1',
        });
        expect(forwarded).toBe('');
      }
    );

    it('does NOT forward requestId for a non-admin viewing another user\'s awaiting_search request', async () => {
      const forwarded = await openInteractiveAndReadForwardedRequestId({
        user: { id: 'user-2', username: 'other' },
        requestStatus: 'awaiting_search',
        requestId: 'req-from-user-1',
        requestedByUserId: 'user-1',
      });
      expect(forwarded).toBe('');
    });

    it('forwards requestId for an admin viewing another user\'s awaiting_search request', async () => {
      const forwarded = await openInteractiveAndReadForwardedRequestId({
        user: { id: 'admin-1', username: 'admin', role: 'admin' },
        requestStatus: 'awaiting_search',
        requestId: 'req-from-user-1',
        requestedByUserId: 'user-1',
      });
      expect(forwarded).toBe('req-from-user-1');
    });

    it('uses the format-aware audiobook request tuple instead of the caller row status', async () => {
      const forwarded = await openInteractiveAndReadForwardedRequestId({
        user: { id: 'admin-1', username: 'admin', role: 'admin' },
        requestStatus: 'pending',
        requestId: 'ebook-request',
        requestedByUserId: 'ebook-owner',
        audiobookStatus: 'awaiting_search',
        audiobookRequestId: 'audiobook-request',
        audiobookRequestedByUserId: 'audiobook-owner',
      });
      expect(forwarded).toBe('audiobook-request');
    });

    it('does NOT forward requestId when caller omits requestId entirely', async () => {
      const forwarded = await openInteractiveAndReadForwardedRequestId({
        user: { id: 'user-1', username: 'u', role: 'admin' },
        requestStatus: 'awaiting_search',
        requestId: null,
        requestedByUserId: 'user-1',
      });
      expect(forwarded).toBe('');
    });

    describe('ebook request opened from My Requests (#281)', () => {
      const openEbookSearch = async (status: string, user = { id: 'user-1', username: 'u' }) => {
        useAuthMock.mockReturnValue({ user });
        const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');

        render(
          <AudiobookDetailsModal
            asin="ASIN123"
            isOpen={true}
            onClose={vi.fn()}
            requestStatus={status}
            requestId="ebook-1"
            requestedByUserId="user-1"
            requestType="ebook"
          />
        );

        await act(async () => {});
        fireEvent.click(screen.getByTitle('Interactive Search'));
        return screen.getByTestId('interactive-modal');
      };

      it.each(['pending', 'failed', 'awaiting_search'])(
        'searches ebooks for that request when it is %s',
        async (status) => {
          const modal = await openEbookSearch(status);
          expect(modal).toHaveAttribute('data-search-mode', 'ebook');
          expect(modal).toHaveAttribute('data-request-id', 'ebook-1');
        }
      );

      it.each(['searching', 'downloading', 'awaiting_release'])(
        'searches ebooks by ASIN without the request id when it is %s',
        async (status) => {
          const modal = await openEbookSearch(status);
          expect(modal).toHaveAttribute('data-search-mode', 'ebook');
          expect(modal).toHaveAttribute('data-request-id', '');
        }
      );

      it('does not forward another user ebook request id to a non-admin', async () => {
        const modal = await openEbookSearch('failed', { id: 'user-2', username: 'other' });
        expect(modal).toHaveAttribute('data-search-mode', 'ebook');
        expect(modal).toHaveAttribute('data-request-id', '');
      });

      it.each([
        [true, 'Ebook request submitted for approval!'],
        [false, 'Ebook download started!'],
      ])('a pick with needsApproval %s shows "%s"', async (needsApproval, toast) => {
        modalOutcome.value = { needsApproval };
        await openEbookSearch('failed');

        fireEvent.click(screen.getByTestId('interactive-modal-success'));

        expect(screen.getByText(toast)).toBeInTheDocument();
      });
    });
  });

  it.each([
    ['Book 1', 'Glass Harbor, Book 1'],
    ['1.5', 'Glass Harbor, Book 1.5'],
  ])('prints the series part %j once ("Book N" only for a bare number)', async (seriesPart, line) => {
    useAudiobookDetailsMock.mockReturnValue({ audiobook: { ...audiobookDetails, series: 'Glass Harbor', seriesPart }, isLoading: false, error: null });
    const { AudiobookDetailsModal } = await import('@/components/audiobooks/AudiobookDetailsModal');
    render(<AudiobookDetailsModal asin="ASIN123" isOpen={true} onClose={vi.fn()} />);
    await act(async () => {});

    expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.queryByText(/Book Book/)).toBeNull();
  });
});
