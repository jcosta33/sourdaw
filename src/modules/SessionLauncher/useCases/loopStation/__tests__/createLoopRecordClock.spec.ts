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
});
