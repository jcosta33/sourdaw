import { type ReactElement } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, it, expect, vi } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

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

describe('EmptyArrangeOverlay', () => {
    beforeEach(() => {
        executeUserAppAction.mockClear();
    });

    it.each([/^Audio/, /^MIDI/])('keeps an edge on the %s card under forced colours', (name) => {
        render(<EmptyArrangeOverlay />);

        const card = screen.getByRole('button', { name });
        expect(card).toHaveClass(...FORCED_EDGE_CLASS_NAME.split(' '));
        expect(card).not.toHaveClass('forced-colors:focus-visible:daw-forced-focus');
    });

    it.each([
        [/^Audio/, 'audio'],
        [/^MIDI/, 'midi'],
    ])('focuses the first track row after the %s card adds the first track', (name, kind) => {
        const { rerender } = render(<OverlayHarness showTrack={false} />);
        const card = screen.getByRole('button', { name });
        card.focus();
        fireEvent.click(card);
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'addTrack', payload: { kind } });

        rerender(<OverlayHarness showTrack />);

        expect(firstTrackRow()).toHaveFocus();
    });

    it('focuses the workspace landmark when the overlay leaves and no track row exists', () => {
        const { rerender } = render(<OverlayHarness showTrack={false} />);
        const card = screen.getByRole('button', { name: /^Audio/ });
        card.focus();
        fireEvent.click(card);

        rerender(<OverlayHarness showTrack showRow={false} />);

        expect(screen.getByText('Workspace')).toHaveFocus();
    });

    it('leaves focus on another control when it moved there before the overlay left', () => {
        const { rerender } = render(<OverlayHarness showTrack={false} />);
        const card = screen.getByRole('button', { name: /^Audio/ });
        card.focus();
        fireEvent.click(card);
        const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
        elsewhere.focus();

        rerender(<OverlayHarness showTrack />);

        expect(elsewhere).toHaveFocus();
    });

    it('leaves focus alone when it unmounts without an add request', () => {
        const { rerender } = render(<OverlayHarness showTrack={false} />);

        rerender(<OverlayHarness showTrack />);

        expect(document.activeElement).toBe(document.body);
    });
});
