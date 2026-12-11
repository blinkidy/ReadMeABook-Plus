/**
 * Component: Audiobook Card, access requests for a book already in the library
 * Documentation: documentation/frontend/components.md
 *
 * Only a card whose libraryAccess is 'request' (own ASIN in the library, requester tags on) offers
 * Request; without the field the card is main's.
 */

// @vitest-environment jsdom

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const modalProps = vi.hoisted(() => vi.fn());

vi.mock('@/components/audiobooks/AudiobookDetailsModal', () => ({
  AudiobookDetailsModal: (props: { libraryAccess?: string | null; isAvailable?: boolean; requestStatus?: string }) => {
    modalProps(props);
    return <div data-testid="details-modal" data-access={String(props.libraryAccess)} />;
  },
}));
vi.mock('next/image', () => ({ __esModule: true, default: () => null }));

const { AudiobookCard } = await import('@/components/audiobooks/AudiobookCard');

const inLibrary = { asin: 'ASIN1', title: 'Book', author: 'Author', isAvailable: true, requestStatus: 'available' };
beforeEach(() => vi.clearAllMocks());

describe('AudiobookCard library access', () => {
  it.each([
    [undefined, 'In Your Library', null],
    ['request', 'Request access', 'request'],
    ['requested', 'Access Requested', 'requested'],
    ['denied', 'Access Denied', 'denied'],
  ] as const)('opens the details with access state %s', (access, label, expectedAccess) => {
    render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: access }} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View details for Book by Author' }));
    expect(modalProps.mock.lastCall?.[0]).toMatchObject({ isOpen: true, libraryAccess: expectedAccess });
  });

  it('ignores a stale access state when the book is absent from the library', () => {
    render(<AudiobookCard audiobook={{ asin: 'ASIN2', title: 'B', author: 'A', libraryAccess: 'request' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'View details for B by A' }));
    expect(modalProps.mock.lastCall?.[0]).toMatchObject({ isOpen: true, libraryAccess: null });
  });

  it.each([
    ['requested', 'bg-blue-400'],
    ['denied', 'bg-red-400'],
  ] as const)('%s: the cover takes main\'s tone for that request state (%s dot), nothing emerald', (access, dot) => {
    const { container } = render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: access }} />);

    expect(container.querySelector('[class*="emerald"]')).toBeNull();
    expect(container.querySelector(`.${dot}`)).not.toBeNull();
  });

  it('request: no dot and no ring, as main\'s requestable book (no fall back to emerald)', () => {
    const { container } = render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: 'request' }} />);

    expect(container.querySelector('[class*="emerald"]')).toBeNull();
    expect(container.querySelector('div.absolute.top-3.right-3.rounded-full, .ring-2')).toBeNull();
  });

  it('no libraryAccess: main\'s emerald ring and dot', () => {
    const { container } = render(<AudiobookCard audiobook={inLibrary} />);

    expect(container.querySelector('[class*="ring-emerald"]')).not.toBeNull();
    expect(container.querySelector('.bg-emerald-400')).not.toBeNull();
  });

  it('the modal reports an ordinary request back to the card: Requested', () => {
    render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: 'request' }} />);
    const { onLibraryAccessChange } = modalProps.mock.calls.at(-1)![0] as { onLibraryAccessChange: (a: string | null) => void };

    act(() => onLibraryAccessChange('ordinary'));

    expect(screen.getByText('Requested')).toBeTruthy();
    expect(modalProps.mock.calls.at(-1)![0]).toMatchObject({ isAvailable: false, requestStatus: 'pending' });
  });

  it('the modal reports a state change back to the card', async () => {
    render(<AudiobookCard audiobook={{ ...inLibrary, libraryAccess: 'request' }} />);
    const { onLibraryAccessChange } = modalProps.mock.calls.at(-1)![0] as { onLibraryAccessChange: (a: string | null) => void };

    act(() => onLibraryAccessChange('requested'));

    expect(screen.getByText('Access Requested')).toBeTruthy();
  });
});
