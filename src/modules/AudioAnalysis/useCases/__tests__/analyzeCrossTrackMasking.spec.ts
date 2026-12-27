import { describe, expect, it } from 'vitest';

import { analyzeCrossTrackMasking } from '../analyzeCrossTrackMasking';

const SAMPLE_RATE = 48000;

function makeBuffer(channels: readonly Float32Array[], sampleRate = SAMPLE_RATE): AudioBuffer {
    const length = channels[0]?.length ?? 0;
    return {
        length,
        duration: length / sampleRate,
        sampleRate,
        numberOfChannels: channels.length,
        getChannelData(index: number) {
            return channels[index] ?? new Float32Array(length);
        },
        copyFromChannel() {},
        copyToChannel() {},
    } as unknown as AudioBuffer;
}

function sineSegment(
    frequencyHz: number,
    totalLength: number,
    startSample: number,
    endSample: number,
    amplitude: number
): Float32Array {
    const samples = new Float32Array(totalLength);
    for (let i = startSample; i < endSample && i < totalLength; i++) {
        samples[i] = amplitude * Math.sin((2 * Math.PI * frequencyHz * i) / SAMPLE_RATE);
    }
    return samples;
}

describe('analyzeCrossTrackMasking', () => {
    it('detects simultaneous same-band masking with accurate dominantTrackId and averageDeltaDb', () => {
        const length = SAMPLE_RATE; // 1 second
        const trackA = makeBuffer([sineSegment(2000, length, 0, length, 0.5)]);
        const trackB = makeBuffer([sineSegment(2000, length, 0, length, 0.25)]);

        const result = analyzeCrossTrackMasking({
            tracks: [
                { trackId: 'vocal', name: 'Lead Vocal', buffer: trackA },
                { trackId: 'guitar', name: 'Rhythm Guitar', buffer: trackB },
            ],
        });

        expect(result.analyzedTrackCount).toBe(2);
        expect(result.frameCount).toBeGreaterThan(0);
        expect(result.conflicts.length).toBeGreaterThan(0);

        const top = result.conflicts[0]!;
        expect(top.bandCenterHz).toBe(2000);
        expect(top.dominantTrackId).toBe('vocal');
        expect(top.overlapScore).toBeGreaterThan(0.2);
        expect(top.simultaneousFrameRatio).toBeCloseTo(1, 2);
        // 0.5 vs 0.25 amplitude = ~6.02 dB difference
        expect(top.averageDeltaDb).toBeGreaterThan(5);
        expect(top.averageDeltaDb).toBeLessThan(7);
    });

    it('reports zero masking conflicts for simultaneous signals in disjoint frequency bands', () => {
        const length = SAMPLE_RATE;
        const kick = makeBuffer([sineSegment(63, length, 0, length, 0.6)]);
        const hihat = makeBuffer([sineSegment(4000, length, 0, length, 0.4)]);

        const result = analyzeCrossTrackMasking({
            tracks: [
                { trackId: 'kick', name: 'Kick', buffer: kick },
                { trackId: 'hihat', name: 'Hi-Hat', buffer: hihat },
            ],
        });

        expect(result.conflicts).toEqual([]);
    });

    it('reports zero masking conflicts for same-frequency signals that play at disjoint times', () => {
        const length = SAMPLE_RATE * 2; // 2 seconds
        const firstHalf = makeBuffer([sineSegment(1000, length, 0, SAMPLE_RATE - 4096, 0.5)]);
        const secondHalf = makeBuffer([sineSegment(1000, length, SAMPLE_RATE + 4096, length, 0.5)]);

        const result = analyzeCrossTrackMasking({
            tracks: [
                { trackId: 'a', name: 'Track A', buffer: firstHalf },
                { trackId: 'b', name: 'Track B', buffer: secondHalf },
            ],
        });

        expect(result.conflicts).toEqual([]);
    });

    it('returns empty conflicts and finite metadata for silent, single, or empty track lists', () => {
        const empty = analyzeCrossTrackMasking({ tracks: [] });
        expect(empty.conflicts).toEqual([]);
        expect(empty.analyzedTrackCount).toBe(0);

        const single = analyzeCrossTrackMasking({
            tracks: [{ trackId: 'solo', name: 'Solo', buffer: makeBuffer([sineSegment(440, 8192, 0, 8192, 0.5)]) }],
        });
        expect(single.conflicts).toEqual([]);
        expect(single.analyzedTrackCount).toBe(1);

        const silent = analyzeCrossTrackMasking({
            tracks: [
                { trackId: 's1', name: 'Silent 1', buffer: makeBuffer([new Float32Array(8192)]) },
                { trackId: 's2', name: 'Silent 2', buffer: makeBuffer([new Float32Array(8192)]) },
            ],
        });
        expect(silent.conflicts).toEqual([]);
        const serialized = JSON.stringify(silent);
        expect(JSON.parse(serialized)).toEqual(silent);
    });
});
