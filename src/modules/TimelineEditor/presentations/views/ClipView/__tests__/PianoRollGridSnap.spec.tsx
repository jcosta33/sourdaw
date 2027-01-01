/**
 * The Snap slot writes the session grid that commands outside the roll read.
 * Real toolbar and real stores; only canvas drawing and pointer gestures, which
 * jsdom cannot run, are replaced.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { defaultPianoRollGridState, pianoRollGridStore } from '#/modules/MIDI/stores';

import { bareClipEditor } from '../../../../__tests__/pianoRollEditor';
import { PianoRoll } from '../PianoRoll';

vi.mock('../../../hooks/usePianoRollRenderer', () => ({
    usePianoRollRenderer: vi.fn(() => vi.fn()),
}));

vi.mock('../../../hooks/usePianoRollInteractions', () => ({
    usePianoRollInteractions: vi.fn(() => ({
        handleMouseDown: vi.fn(),
        handleMouseMove: vi.fn(),
        handleMouseUp: vi.fn(),
        handleDoubleClick: vi.fn(),
        handleKeyDown: vi.fn(),
        handleContextMenu: vi.fn(),
        ctxMenu: null,
        setCtxMenu: vi.fn(),
        hoverCursor: 'crosshair',
    })),
}));

const renderRoll = () =>
    render(
        <PianoRoll
            editor={bareClipEditor}
            clipId="clip-1"
            trackId="track-1"
            selectedNoteIds={new Set()}
            onSelectedNoteIdsChange={vi.fn()}
        />,
        { wrapper: TooltipProvider }
    );

const snapSlot = (): HTMLElement => screen.getByTestId('toolbar-snap');

describe('Piano roll Snap', () => {
    beforeEach(() => {
        pianoRollGridStore.set(defaultPianoRollGridState);
    });

    it('stores the chosen Snap and keeps it when the roll is reopened', () => {
        const roll = renderRoll();
        expect(snapSlot()).toHaveAccessibleName('Snap 1/16');

        fireEvent.keyDown(snapSlot(), { key: 'Enter' });
        fireEvent.click(screen.getByRole('menuitemradio', { name: '1/8' }));

        expect(pianoRollGridStore.value?.gridSnap).toBe(0.5);
        expect(snapSlot()).toHaveAccessibleName('Snap 1/8');

        roll.unmount();
        renderRoll();

        expect(snapSlot()).toHaveAccessibleName('Snap 1/8');
    });
});
