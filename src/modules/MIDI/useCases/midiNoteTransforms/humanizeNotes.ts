import { generateSeed } from '#/utils/SeededRandom/SeededRandom';

import { humanizeMidiNotes } from '../../transformers/humanizeMidiNotes';
import { updateNotesForClip } from '../midiNoteCrud/updateNotesForClip';

/**
 * Adds random timing and velocity variation to notes.
 * Accepts an optional seed for deterministic reproducibility (undo/redo).
 * Returns the seed used, so callers can store it for replay.
 */
export function humanizeNotes(
    clipId: string,
    timingAmount: number,
    velocityAmount?: number,
    seedOrSelection?: number | { seed?: number; noteIds: string[] }
): number {
    const vAmount = velocityAmount ?? timingAmount;
    const seed = typeof seedOrSelection === 'number' ? seedOrSelection : seedOrSelection?.seed;
    const noteIds = typeof seedOrSelection === 'object' ? seedOrSelection.noteIds : undefined;
    const usedSeed = seed ?? generateSeed();

    updateNotesForClip(clipId, (notes) =>
        humanizeMidiNotes({ notes, timingAmount, velocityAmount: vAmount, seed: usedSeed, noteIds })
    );

    return usedSeed;
}
