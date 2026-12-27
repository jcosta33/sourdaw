import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../getWritableMidiClipReplayGuard', () => ({
    getWritableMidiClipReplayGuardForBatch: vi.fn(() => ({
        trackId: 'track-1',
        expectedTrackFrozen: false,
        expectedClipLocked: false,
    })),
}));

import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { createSeededRandom } from '#/utils/SeededRandom/SeededRandom';

import { midiStore } from '../../../stores/midiStore';
import { handleHumanizeNotes } from '../handleHumanizeNotes';
import { handleRestoreMidiClipNotes } from '../handleRestoreMidiClipNotes';

type HumanizeNotesAction = Parameters<typeof handleHumanizeNotes.execute>[0];

function note(id: string) {
    return {
        id,
        pitch: 60,
        startBeat: 1,
        duration: 0.25,
        velocity: 100,
    };
}

function seedStore() {
    midiStore.set({
        notesByClipId: { clip1: [note('a'), note('b'), note('c')] },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
}

function snapshot() {
    return (midiStore.value?.notesByClipId.clip1 ?? []).map((node) => ({
        startBeat: node.startBeat,
        velocity: node.velocity,
    }));
}

describe('handleHumanizeNotes — deterministic undo/redo (item #2)', () => {
    beforeEach(seedStore);

    it('captures the RNG seed into the action payload on first execute', () => {
        const action: HumanizeNotesAction = {
            type: 'humanizeNotes',
            payload: { clipId: 'clip1', amount: 0.5 },
        };

        void handleHumanizeNotes.execute(action);

        // The handler writes back the seed it used so the stored undo entry —
        // which executeAppAction replays verbatim on redo — can reproduce it.
        expect(Number.isFinite(action.payload.seed)).toBe(true);
    });

    it('reproduces identical offsets when the same action object is replayed (redo)', () => {
        const action: HumanizeNotesAction = {
            type: 'humanizeNotes',
            payload: { clipId: 'clip1', amount: 0.5 },
        };

        // First execute — random seed generated and captured.
        void handleHumanizeNotes.execute(action);
        const firstResult = snapshot();

        // The humanized offsets must actually move the notes, otherwise the
        // determinism claim would be vacuously true.
        expect(firstResult).not.toEqual([
            { startBeat: 1, velocity: 100 },
            { startBeat: 1, velocity: 100 },
            { startBeat: 1, velocity: 100 },
        ]);

        // Simulate undo→redo: reset the doc to its pre-humanize state and replay
        // the SAME action object (now carrying the captured seed), exactly as
        // executeAppAction does on redo.
        seedStore();
        expect(action.payload.seed).toBeDefined();
        void handleHumanizeNotes.execute(action);
        const replayResult = snapshot();

        expect(replayResult).toEqual(firstResult);
    });

    it('is non-deterministic across separate executes without a captured seed', () => {
        // Two independent first-executes (no captured seed) should almost always
        // diverge — this guards against the regression where the handler pinned
        // a constant seed and made every humanize identical.
        const actionA: HumanizeNotesAction = { type: 'humanizeNotes', payload: { clipId: 'clip1', amount: 0.5 } };
        void handleHumanizeNotes.execute(actionA);
        const resultA = snapshot();

        seedStore();
        const actionB: HumanizeNotesAction = { type: 'humanizeNotes', payload: { clipId: 'clip1', amount: 0.5 } };
        void handleHumanizeNotes.execute(actionB);
        const resultB = snapshot();

        expect(actionA.payload.seed).not.toBe(actionB.payload.seed);
        expect(resultB).not.toEqual(resultA);
    });
});

describe('handleHumanizeNotes — a lone dispatch with an invalid amount', () => {
    beforeEach(seedStore);

    it.each([
        { name: 'a NaN amount', payload: { amount: Number.NaN } },
        { name: 'an amount above 1', payload: { amount: 3 } },
        { name: 'a negative amount', payload: { amount: -1 } },
        { name: 'a velocityAmount above 1', payload: { amount: 0.5, velocityAmount: 2 } },
        { name: 'a NaN velocityAmount', payload: { amount: 0.5, velocityAmount: Number.NaN } },
    ])('refuses $name in execute and leaves the notes unchanged', ({ payload }) => {
        const before = snapshot();
        const action: HumanizeNotesAction = { type: 'humanizeNotes', payload: { clipId: 'clip1', ...payload } };

        expect(handleHumanizeNotes.execute(action)).toEqual({ status: 'conflict' });

        expect(snapshot()).toEqual(before);
    });
});

describe('handleHumanizeNotes — notes at the clip start', () => {
    function findSeedDrawingNegativeTimingOffset(): number {
        for (let seed = 1; seed < 1000; seed += 1) {
            const rng = createSeededRandom(seed);
            const timingDraw = rng();
            const velocityStep = Math.round((rng() - 0.5) * 10);
            if (timingDraw < 0.5 && velocityStep !== 0) {
                return seed;
            }
        }
        throw new Error('No seed draws a negative timing offset');
    }

    it('keeps a note at beat 0 at beat 0 and restores it exactly on undo', () => {
        midiStore.set({
            notesByClipId: { clip1: [{ ...note('a'), startBeat: 0 }] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const action: HumanizeNotesAction = {
            type: 'humanizeNotes',
            payload: { clipId: 'clip1', amount: 1, seed: findSeedDrawingNegativeTimingOffset() },
        };
        const inverse = handleHumanizeNotes.describe(action).inverseAction;

        void handleHumanizeNotes.execute(action);

        expect(midiStore.value?.notesByClipId.clip1?.[0]?.startBeat).toBe(0);
        if (inverse?.type !== 'restoreMidiClipNotes') {
            throw new Error('Expected a restoreMidiClipNotes inverse');
        }
        // The undo guard names exactly the notes the write left, and its restore target is the original note.
        expect(inverse.payload.expectedNotes).toEqual(midiStore.value?.notesByClipId.clip1);
        expect(inverse.payload.notes).toEqual([{ ...note('a'), startBeat: 0 }]);
        expect(handleRestoreMidiClipNotes.validateSessionActionArguments?.(inverse.payload)).toBe(true);
    });
});

describe('handleHumanizeNotes — saved session entries', () => {
    beforeEach(seedStore);

    function describedEntry(): HandlerSessionActionEntry {
        const action: HumanizeNotesAction = {
            type: 'humanizeNotes',
            payload: { clipId: 'clip1', amount: 1, seed: 7 },
        };
        const described = handleHumanizeNotes.describe(action);
        if (!described.inverseAction || !described.redoAction) {
            throw new Error('Expected an inverse and a redo');
        }
        return { action, inverseAction: described.inverseAction, redoAction: described.redoAction };
    }

    it('admits the entry of a seeded humanize and drops one without a seed or for another action', () => {
        const seeded = describedEntry();
        expect(handleHumanizeNotes.validateSessionEntry?.(seeded)).toBe(true);

        const unseededAction: AppAction = { type: 'humanizeNotes', payload: { clipId: 'clip1', amount: 1 } };
        expect(handleHumanizeNotes.validateSessionEntry?.({ ...seeded, action: unseededAction })).toBe(false);

        const foreign: AppAction = { type: 'invertNotes', payload: { clipId: 'clip1' } };
        expect(handleHumanizeNotes.validateSessionEntry?.({ ...seeded, action: foreign })).toBe(false);
    });
});
