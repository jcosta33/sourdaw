import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { type MidiNote } from '../../../../models/MidiNoteViewTypes';
import { DEFAULT_CLIP_COLOR, getNotePalette } from '../notePalette';
import { type ActiveNotesInput, drawActiveNotes } from '../noteRenderer';

const SANS_LIST = "'Made Up Sans', sans-serif";

const note: MidiNote = { id: 'note-a', pitch: 60, startBeat: 0, duration: 4, velocity: 100 };

describe('drawActiveNotes fonts', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
    });

    it('labels a note in the app sans font at its size weight', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('expected the 2d canvas stub');
        }

        drawActiveNotes({
            ctx,
            pitchToRow: new Map([[60, 0]]),
            notes: [note],
            beatWidth: 40,
            selectedNoteIds: new Set(),
            tracks: null,
            trackId: 'track',
            clipId: 'clip',
            view: { leftPx: 0, rightPx: 1000 },
            dragPreview: null,
            rowHeight: 16,
            rowColorFor: () => '#141210',
            pointedNoteId: null,
            audibleWindow: undefined,
        });

        expect(ctx.font).toBe(`500 11px ${SANS_LIST}`);
    });
});

describe('drawActiveNotes colours', () => {
    const ROW_COLOR = '#141210';

    afterEach(() => {
        vi.restoreAllMocks();
    });

    type Painted = { bodies: unknown[]; labels: unknown[]; strips: number[] };

    function paint(
        notes: MidiNote[],
        overrides: Partial<Pick<ActiveNotesInput, 'selectedNoteIds' | 'audibleWindow'>> = {}
    ): Painted {
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new TypeError('expected the 2d canvas stub');
        }
        const painted: Painted = { bodies: [], labels: [], strips: [] };
        vi.spyOn(ctx, 'fill').mockImplementation(() => {
            painted.bodies.push(ctx.fillStyle);
        });
        vi.spyOn(ctx, 'fillText').mockImplementation(() => {
            painted.labels.push(ctx.fillStyle);
        });
        vi.spyOn(ctx, 'fillRect').mockImplementation((left) => {
            if (ctx.fillStyle === ROW_COLOR) {
                painted.strips.push(left);
            }
        });

        drawActiveNotes({
            ctx,
            pitchToRow: new Map([[60, 0]]),
            notes,
            beatWidth: 40,
            selectedNoteIds: new Set(),
            tracks: null,
            trackId: 'track',
            clipId: 'clip',
            view: { leftPx: 0, rightPx: 1000 },
            dragPreview: null,
            rowHeight: 16,
            rowColorFor: () => ROW_COLOR,
            pointedNoteId: null,
            audibleWindow: undefined,
            ...overrides,
        });

        return painted;
    }

    it('fills each note by its velocity and labels it in the ink of that fill', () => {
        const palette = getNotePalette(DEFAULT_CLIP_COLOR);

        const { bodies, labels } = paint([
            { ...note, id: 'soft', velocity: 20 },
            { ...note, id: 'loud', startBeat: 4, velocity: 120 },
        ]);

        expect(palette.fills[20]).not.toBe(palette.fills[120]);
        expect(bodies).toEqual([palette.fills[20], palette.fills[120]]);
        expect(labels).toEqual([palette.labelInks[20], palette.labelInks[120]]);
    });

    it('fills a selected note in its selected colour', () => {
        const palette = getNotePalette(DEFAULT_CLIP_COLOR);

        const { bodies, labels } = paint([note], { selectedNoteIds: new Set([note.id]) });

        expect(palette.selectedFills[100]).not.toBe(palette.fills[100]);
        expect(bodies).toEqual([palette.selectedFills[100]]);
        expect(labels).toEqual([palette.selectedLabelInks[100]]);
    });

    it('parts touching notes with the row colour, except where the grid is veiled', () => {
        const touching = [0, 1, 2, 3].map((beat) => ({ ...note, id: `at-${beat}`, startBeat: beat, duration: 1 }));

        const audible = paint(touching);
        // Beat 1 starts on the window's edge, beat 3 past its end.
        const trimmed = paint(touching, {
            audibleWindow: { startBeat: 1, endBeat: 3, windowLengthBeats: 2 },
        });

        expect(audible.strips).toEqual([-0.5, 39.5, 79.5, 119.5]);
        expect(trimmed.strips).toEqual([79.5]);
    });
});
