import { afterEach, describe, expect, it, vi } from 'vitest';

import { describeAudioContextDiagnostic } from '../describeAudioContextDiagnostic';

class FakeAudioContext {
    state: AudioContextState;
    currentTime: number;
    sampleRate: number;
    baseLatency: number;
    outputLatency: number;

    constructor(init: {
        state: AudioContextState;
        currentTime: number;
        sampleRate: number;
        baseLatency: number;
        outputLatency: number;
    }) {
        this.state = init.state;
        this.currentTime = init.currentTime;
        this.sampleRate = init.sampleRate;
        this.baseLatency = init.baseLatency;
        this.outputLatency = init.outputLatency;
    }
}

describe('describeAudioContextDiagnostic', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('returns null for null, undefined, non-AudioContext objects, and when AudioContext is undefined', () => {
        vi.stubGlobal('AudioContext', FakeAudioContext);

        expect(describeAudioContextDiagnostic(null)).toBeNull();
        expect(describeAudioContextDiagnostic(undefined)).toBeNull();
        expect(
            describeAudioContextDiagnostic({
                state: 'running',
                currentTime: 1,
                sampleRate: 48_000,
                baseLatency: 0.005,
                outputLatency: 0.01,
            })
        ).toBeNull();

        const valid = new FakeAudioContext({
            state: 'running',
            currentTime: 1,
            sampleRate: 48_000,
            baseLatency: 0.005,
            outputLatency: 0.01,
        });
        vi.stubGlobal('AudioContext', undefined);
        expect(describeAudioContextDiagnostic(valid)).toBeNull();
    });

    it('returns stable opaque ids for the same context, distinct ids for different contexts, and exact plain fields', () => {
        vi.stubGlobal('AudioContext', FakeAudioContext);

        const first = new FakeAudioContext({
            state: 'running',
            currentTime: 3.25,
            sampleRate: 48_000,
            baseLatency: 0.004,
            outputLatency: 0.009,
        });
        const second = new FakeAudioContext({
            state: 'suspended',
            currentTime: 0.5,
            sampleRate: 44_100,
            baseLatency: 0.008,
            outputLatency: 0.012,
        });

        const firstSnapshot = describeAudioContextDiagnostic(first);
        const firstAgain = describeAudioContextDiagnostic(first);
        const secondSnapshot = describeAudioContextDiagnostic(second);

        expect(firstSnapshot).not.toBeNull();
        expect(firstAgain).not.toBeNull();
        expect(secondSnapshot).not.toBeNull();

        expect(firstSnapshot?.id).toBe(firstAgain?.id);
        expect(secondSnapshot?.id).not.toBe(firstSnapshot?.id);

        expect(firstSnapshot).toEqual({
            id: firstSnapshot?.id,
            state: 'running',
            currentTime: 3.25,
            sampleRate: 48_000,
            baseLatency: 0.004,
            outputLatency: 0.009,
        });
        expect(secondSnapshot).toEqual({
            id: secondSnapshot?.id,
            state: 'suspended',
            currentTime: 0.5,
            sampleRate: 44_100,
            baseLatency: 0.008,
            outputLatency: 0.012,
        });
    });
});
