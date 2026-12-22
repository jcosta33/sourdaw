/**
 * The Snap buttons write the session grid that commands outside the roll read.
 * Real toolbar and real stores; only canvas drawing and pointer gestures, which
 * jsdom cannot run, are replaced.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultPianoRollGridState, pianoRollGridStore } from '#/modules/MIDI/stores';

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
        <PianoRoll clipId="clip-1" trackId="track-1" selectedNoteIds={new Set()} onSelectedNoteIdsChange={vi.fn()} />
    );

describe('Piano roll Snap', () => {
    beforeEach(() => {
        pianoRollGridStore.set(defaultPianoRollGridState);
    });

    it('stores the chosen Snap and keeps it when the roll is reopened', () => {
        const roll = renderRoll();
        expect(screen.getByRole('button', { name: '1/16' })).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(screen.getByRole('button', { name: '1/8' }));

        expect(pianoRollGridStore.value?.gridSnap).toBe(0.5);
        expect(screen.getByRole('button', { name: '1/8' })).toHaveAttribute('aria-pressed', 'true');

        roll.unmount();
        renderRoll();

        expect(screen.getByRole('button', { name: '1/8' })).toHaveAttribute('aria-pressed', 'true');
    });
});
