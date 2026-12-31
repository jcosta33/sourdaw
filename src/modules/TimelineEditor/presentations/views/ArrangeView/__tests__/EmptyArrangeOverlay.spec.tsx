import { type ReactElement } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, it, expect, vi } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { EmptyArrangeOverlay } from '../EmptyArrangeOverlay';

const executeUserAppAction = vi.hoisted(() => vi.fn());
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction,
}));

function OverlayHarness({ showTrack, showRow = true }: { showTrack: boolean; showRow?: boolean }): ReactElement {
    return (
        <>
            {showTrack ? (
                <>
                    {showRow ? (
                        <div role="grid" aria-label="Track list">
                            <div role="row" data-track-id="first" tabIndex={-1}>
                                First track
                            </div>
                            <div role="row" data-track-id="second" tabIndex={-1}>
                                Second track
                            </div>
                        </div>
                    ) : null}
                    <main data-focus-landmark="" tabIndex={-1}>
                        Workspace
                    </main>
                </>
            ) : (
                <EmptyArrangeOverlay />
            )}
            <button type="button">Elsewhere</button>
        </>
    );
}

const firstTrackRow = (): HTMLElement => {
    const row = document.querySelector<HTMLElement>('[role="grid"][aria-label="Track list"] [data-track-id="first"]');
    if (!row) {
        throw new Error('Expected the first track row');
    }
    return row;
};

const mockTrackAddition = (kind: 'audio' | 'midi'): void => {
    executeUserAppAction.mockImplementationOnce(() => {
        trackStore.set({
            ...defaultTrackState,
            tracks: [createTrack({ id: 'added-track', name: 'Added track', kind })],
        });
        return Promise.resolve();
    });
};

describe('EmptyArrangeOverlay', () => {
    beforeEach(() => {
        executeUserAppAction.mockClear();
        trackStore.set({ ...defaultTrackState, tracks: [] });
    });

    it('marks the first-track block for the tour', () => {
        const { container } = render(<EmptyArrangeOverlay />);

        const marked = container.querySelector('[data-onboarding="empty-arrange"]');
        expect(marked).toContainElement(screen.getByText('Add your first track'));
        expect(marked).toContainElement(screen.getByRole('button', { name: /^MIDI/ }));
    });

    it.each([/^Audio/, /^MIDI/])('draws the %s choice as the shared 40px key with its focus ring', (name) => {
        render(<EmptyArrangeOverlay />);

        const key = screen.getByRole('button', { name });
        expect(key).toHaveAttribute('data-variant', 'default');
        expect(key).toHaveAttribute('data-size', 'xl');
        expect(key).toHaveClass('daw-key', 'focus-visible:ring-1', 'focus-visible:outline-hidden');
    });

    it('marks the whole timeline only while files are dragged over it', () => {
        const { container } = render(<EmptyArrangeOverlay />);
        const dropTarget = container.firstElementChild;
        if (!dropTarget) {
            throw new Error('Expected the drop target');
        }
        expect(dropTarget).not.toHaveClass('border-dashed');

        fireEvent.dragOver(screen.getByText('Add your first track'), { dataTransfer: {} });

        expect(dropTarget).toHaveClass('border-2', 'border-dashed', 'border-lit');

        fireEvent.dragLeave(dropTarget);

        expect(dropTarget).not.toHaveClass('border-dashed');
    });

    it.each<[RegExp, 'audio' | 'midi']>([
        [/^Audio/, 'audio'],
        [/^MIDI/, 'midi'],
    ])('focuses the first track row after the %s key adds the first track', async (name, kind) => {
        mockTrackAddition(kind);
        const { rerender } = render(<OverlayHarness showTrack={false} />);
        const card = screen.getByRole('button', { name });
        card.focus();
        fireEvent.click(card);
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'addTrack', payload: { kind } });
        await executeUserAppAction.mock.results.at(-1)?.value;

        rerender(<OverlayHarness showTrack />);

        expect(firstTrackRow()).toHaveFocus();
    });

    it('focuses the workspace landmark when the overlay leaves and no track row exists', async () => {
        mockTrackAddition('audio');
        const { rerender } = render(<OverlayHarness showTrack={false} />);
        const card = screen.getByRole('button', { name: /^Audio/ });
        card.focus();
        fireEvent.click(card);
        await executeUserAppAction.mock.results.at(-1)?.value;

        rerender(<OverlayHarness showTrack showRow={false} />);

        expect(screen.getByText('Workspace')).toHaveFocus();
    });

    it('leaves focus on another control when it moved there before the overlay left', async () => {
        mockTrackAddition('audio');
        const { rerender } = render(<OverlayHarness showTrack={false} />);
        const card = screen.getByRole('button', { name: /^Audio/ });
        card.focus();
        fireEvent.click(card);
        const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
        elsewhere.focus();
        await executeUserAppAction.mock.results.at(-1)?.value;

        rerender(<OverlayHarness showTrack />);

        expect(elsewhere).toHaveFocus();
    });

    it('does not focus a track row or the landmark after a refused add and an unrelated unmount', async () => {
        executeUserAppAction.mockResolvedValueOnce(undefined);
        const { rerender } = render(<OverlayHarness showTrack={false} />);
        const card = screen.getByRole('button', { name: /^Audio/ });
        card.focus();
        fireEvent.click(card);
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'addTrack', payload: { kind: 'audio' } });
        await executeUserAppAction.mock.results.at(-1)?.value;
        expect(trackStore.value?.tracks).toHaveLength(0);

        rerender(<OverlayHarness showTrack />);

        expect(firstTrackRow()).not.toHaveFocus();
        expect(screen.getByText('Workspace')).not.toHaveFocus();
        expect(document.activeElement).toBe(document.body);
    });

    it('leaves focus alone when it unmounts without an add request', () => {
        const { rerender } = render(<OverlayHarness showTrack={false} />);

        rerender(<OverlayHarness showTrack />);

        expect(document.activeElement).toBe(document.body);
    });
});
