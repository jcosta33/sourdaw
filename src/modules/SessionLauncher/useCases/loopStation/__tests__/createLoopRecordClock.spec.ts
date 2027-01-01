import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    captureGestureClock,
    defaultTransportState,
    tempoMapStore,
    timeSignatureMapStore,
    transportStore,
} from '#/modules/Transport/stores';

import { createLoopRecordClock } from '../createLoopRecordClock';

vi.mock('#/modules/AudioEngine/useCases', () => ({
    createNativeRecordingCaptureClock: () => ({ read: () => ({ carrier: 'browser' }) }),
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({ captureProjectRootIdentity: () => 'project' }));
vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    captureGestureClock: vi.fn(),
}));
vi.mock('#/modules/Transport/useCases', () => ({
    getConstantMeterInRange: ({
        changes,
        fromBeat,
        toBeat,
        defaultNumerator,
        defaultDenominator,
    }: {
        changes: ReadonlyArray<{ beat: number; numerator: number; denominator: number }>;
        fromBeat: number;
        toBeat: number;
        defaultNumerator: number;
        defaultDenominator: number;
    }) => {
        if (!Number.isFinite(fromBeat) || !Number.isFinite(toBeat) || fromBeat >= toBeat) {
            return null;
        }
        const sorted = [...changes].sort((a, b) => a.beat - b.beat);
        const meterAt = (beat: number) => {
            let active = { numerator: defaultNumerator, denominator: defaultDenominator };
            for (const change of sorted) {
                if (change.beat > beat) {
                    break;
                }
                active = { numerator: change.numerator, denominator: change.denominator };
            }
            return active;
        };
        const first = meterAt(fromBeat + 1e-9 < toBeat ? fromBeat + 1e-9 : fromBeat);
        for (const change of sorted) {
            if (
                change.beat > fromBeat + 1e-9 &&
                change.beat < toBeat - 1e-9 &&
                (change.numerator !== first.numerator || change.denominator !== first.denominator)
            ) {
                return null;
            }
        }
        return first;
    },
    secondsBetweenBeats: (_changes: unknown, from: number, to: number, tempo: number) => ((to - from) * 60) / tempo,
}));

describe('createLoopRecordClock', () => {
    beforeEach(() => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 60,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            playheadPosition: 3.5,
            isLooping: true,
            loopStart: 1,
            loopEnd: 8,
        });
        tempoMapStore.set({ changes: [] });
        timeSignatureMapStore.set({ changes: [] });
        vi.mocked(captureGestureClock).mockReturnValue({
            beat: 3.5,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
    });

    afterEach(() => {
        transportStore.set(defaultTransportState);
        vi.clearAllMocks();
    });

    function setRollingPosition(beat: number) {
        transportStore.update((state) => (state ? { ...state, playheadPosition: beat } : state));
        vi.mocked(captureGestureClock).mockReturnValue({
            beat,
            audioTimeSeconds: 20,
            pendingLoopSeam: null,
            seamsCrossed: 0,
        });
    }

    it('projects a one-bar seam from real 4/4 bar lines with an off-grid loop start', () => {
        const clock = createLoopRecordClock({ sampleRate: 1_000, currentTime: 20 } as AudioContext, 'project');

        const { start, end } = clock.fixedBoundaries(1);

        expect(start).toMatchObject({ beat: 4, pass: 0, frame: 20_500 });
        expect(end.frame).toBe(24_500);
        expect(clock.lengthBeats(start, end)).toBe(4);
    });

    it('starts a fixed pass at the next sounding bar when the off-grid loop end is a bar line', () => {
        setRollingPosition(6.5);
        const clock = createLoopRecordClock({ sampleRate: 1_000, currentTime: 20 } as AudioContext, 'project');

        const { start, end } = clock.fixedBoundaries(1);

        expect(start).toMatchObject({ beat: 4, pass: 1, frame: 24_500 });
        expect(end.frame).toBe(28_500);
        expect(clock.lengthBeats(start, end)).toBe(4);
    });

    it('starts a manual first pass at the next sounding bar when the off-grid loop end is a bar line', () => {
        setRollingPosition(6.5);
        const clock = createLoopRecordClock({ sampleRate: 1_000, currentTime: 20 } as AudioContext, 'project');

        expect(clock.nextBoundary()).toMatchObject({ beat: 4, pass: 1, frame: 24_500 });
    });

    it('keeps a bar-aligned loop start as the initial fixed boundary', () => {
        transportStore.update((state) => (state ? { ...state, loopStart: 4, loopEnd: 8 } : state));
        setRollingPosition(6.5);
        const clock = createLoopRecordClock({ sampleRate: 1_000, currentTime: 20 } as AudioContext, 'project');

        expect(clock.fixedBoundaries(1).start).toMatchObject({ beat: 4, pass: 1, frame: 21_500 });
    });

    it('refuses a fixed start when the loop has no sounding bar line', () => {
        transportStore.update((state) => (state ? { ...state, loopStart: 0.5, loopEnd: 4 } : state));
        setRollingPosition(2);
        const clock = createLoopRecordClock({ sampleRate: 1_000, currentTime: 20 } as AudioContext, 'project');

        expect(() => clock.fixedBoundaries(1)).toThrow('The transport has no reachable bar line for this recording.');
    });

    it('resolves recordedBeatsPerBar in quarter-note beats for 3/4 and compound 6/8 sections', () => {
        timeSignatureMapStore.set({
            changes: [
                { id: 'ts-3-4', beat: 4, numerator: 3, denominator: 4 },
                { id: 'ts-6-8', beat: 10, numerator: 6, denominator: 8 },
            ],
        });
        const clock = createLoopRecordClock({ sampleRate: 1_000, currentTime: 20 } as AudioContext, 'project');

        expect(clock.recordedBeatsPerBar({ beat: 4, pass: 0, frame: 20_500 }, { beat: 7, pass: 0 })).toBe(3);
        expect(clock.recordedBeatsPerBar({ beat: 10, pass: 0, frame: 26_500 }, { beat: 13, pass: 0 })).toBe(3);
    });

    it('returns null when a meter change falls inside the recorded span and uses outgoing meter at end boundary', () => {
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-3-4', beat: 6, numerator: 3, denominator: 4 }],
        });
        const clock = createLoopRecordClock({ sampleRate: 1_000, currentTime: 20 } as AudioContext, 'project');

        expect(clock.recordedBeatsPerBar({ beat: 4, pass: 0, frame: 20_500 }, { beat: 8, pass: 0 })).toBeNull();
        expect(clock.recordedBeatsPerBar({ beat: 4, pass: 0, frame: 20_500 }, { beat: 6, pass: 0 })).toBe(4);
    });

    it('evaluates wrapped spans for constant, mixed, loop-end-aligned, and multi-wrap passes', () => {
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-3-4', beat: 4, numerator: 3, denominator: 4 }],
        });
        transportStore.update((state) => (state ? { ...state, loopStart: 4, loopEnd: 8 } : state));
        setRollingPosition(5);
        const constantClock = createLoopRecordClock({ sampleRate: 1_000, currentTime: 20 } as AudioContext, 'project');
        expect(
            constantClock.recordedBeatsPerBar({ beat: 5, pass: 0, frame: 20_000 }, { beat: 5, pass: 1 })
        ).toBe(3);

        // A change inside the loop makes the wrapped span mixed.
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-3-4', beat: 6, numerator: 3, denominator: 4 }],
        });
        const mixedClock = createLoopRecordClock({ sampleRate: 1_000, currentTime: 20 } as AudioContext, 'project');
        expect(mixedClock.recordedBeatsPerBar({ beat: 5, pass: 0, frame: 20_000 }, { beat: 5, pass: 1 })).toBeNull();

        // A change sitting at or after loopEnd is outside the recorded loop cycle.
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-3-4', beat: 8, numerator: 3, denominator: 4 }],
        });
        const boundaryClock = createLoopRecordClock({ sampleRate: 1_000, currentTime: 20 } as AudioContext, 'project');
        expect(
            boundaryClock.recordedBeatsPerBar({ beat: 4, pass: 0, frame: 20_000 }, { beat: 4, pass: 1 })
        ).toBe(4);

        // A 2-wrap cycle covers [loopStart, loopEnd] in the middle pass even when start/end skip part of it.
        timeSignatureMapStore.set({
            changes: [
                { id: 'ts-3-4', beat: 4.5, numerator: 3, denominator: 4 },
                { id: 'ts-4-4', beat: 7.5, numerator: 4, denominator: 4 },
            ],
        });
        transportStore.update((state) => (state ? { ...state, loopStart: 4, loopEnd: 8 } : state));
        setRollingPosition(7.5);
        const twoWrapClock = createLoopRecordClock({ sampleRate: 1_000, currentTime: 20 } as AudioContext, 'project');
        expect(
            twoWrapClock.recordedBeatsPerBar({ beat: 7.5, pass: 0, frame: 20_000 }, { beat: 7.5, pass: 2 })
        ).toBeNull();
    });
});
