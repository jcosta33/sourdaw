import { afterEach, describe, expect, it } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { type MidiNote } from '../../../../models/MidiNoteViewTypes';
import { drawActiveNotes } from '../noteRenderer';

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
        });

        expect(ctx.font).toBe(`500 11px ${SANS_LIST}`);
    });
});
