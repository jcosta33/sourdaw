import { describe, expect, it } from 'vitest';

import { prepareLoopStationOverdub } from '../prepareLoopStationOverdub';

function createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
        length,
        sampleRate,
        numberOfChannels: channels,
        getChannelData: (channel: number) => {
            const samples = data[channel];
            if (!samples) {
                throw new RangeError('Invalid fixture channel');
            }
            return samples;
        },
    } as AudioBuffer;
}

describe('prepareLoopStationOverdub', () => {
    it('keeps a latency-shifted negative phase and applies feedback to just two whole stereo traversals', () => {
        const snapshot = createBuffer(2, 12, 1_000);
        snapshot.getChannelData(0).set([0.4], 4);
        snapshot.getChannelData(1).set([-0.4], 4);
        snapshot.getChannelData(0).set([0.2], 8);
        const captured = createBuffer(2, 35, 1_000);
        // Partial tail at phase 8, two full passes, partial head at phase 4.
        captured.getChannelData(0).set([0.4], 0);
        captured.getChannelData(0).set([0.2], 8);
        captured.getChannelData(0).set([0.3], 20);
        captured.getChannelData(0).set([0.1], 32);
        captured.getChannelData(1).set([-0.1], 8);
        captured.getChannelData(1).set([0.25], 20);
        captured.getChannelData(1).set([0.05], 32);
        captured.getChannelData(1).set([0.8], 4); // First full pass begins on the faded seam.
        const mixed = prepareLoopStationOverdub({
            snapshot,
            captured,
            captureStartFrame: 1_003,
            playbackStartFrame: 1_000,
            compensationSeconds: 0.007,
            feedback: 0.5,
            createBuffer,
        });
        expect(mixed).not.toBeNull();
        expect(mixed).not.toBe(snapshot);
        expect(mixed?.length).toBe(12);
        expect(mixed?.getChannelData(0)[8]).toBeCloseTo(0.15);
        expect(mixed?.getChannelData(0)[4]).toBeCloseTo(0.6);
        expect(mixed?.getChannelData(1)[4]).toBeCloseTo(0.15);
        expect(mixed?.getChannelData(1)[0]).toBe(0);
        expect(snapshot.getChannelData(0)[4]).toBeCloseTo(0.4);
        expect(captured.getChannelData(1)[4]).toBeCloseTo(0.8);
    });

    it('copies a mono loop into both channels before adding independent stereo input', () => {
        const snapshot = createBuffer(1, 12, 1_000);
        snapshot.getChannelData(0).set([0.4], 4);
        const captured = createBuffer(2, 1, 1_000);
        captured.getChannelData(0).set([0.2]);
        captured.getChannelData(1).set([-0.1]);
        const mixed = prepareLoopStationOverdub({
            snapshot,
            captured,
            captureStartFrame: 1_004,
            playbackStartFrame: 1_000,
            compensationSeconds: 0,
            feedback: 0,
            createBuffer,
        });
        expect(mixed?.numberOfChannels).toBe(2);
        expect(mixed?.getChannelData(0)[4]).toBeCloseTo(0.6);
        expect(mixed?.getChannelData(1)[4]).toBeCloseTo(0.3);
    });
});
