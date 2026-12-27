import { describe, expect, it } from 'vitest';

import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';

import { analyzeCrossTrackMasking } from '../analyzeCrossTrackMasking';

const SAMPLE_RATE = 48000;

function makeBuffer(channels: readonly Float32Array[], sampleRate = SAMPLE_RATE): AudioBuffer {
    const length = channels[0]?.length ?? 0;
    const buffer = MockAudioBuffer.create(channels.length, length, sampleRate);
    for (const [index, samples] of channels.entries()) {
        buffer.getChannelData(index).set(samples);
    }
    return buffer;
}

function sineSegment(
    frequencyHz: number,
    totalLength: number,
    startSample: number,
    endSample: number,
    amplitude: number,
    sampleRate = SAMPLE_RATE
): Float32Array {
    const samples = new Float32Array(totalLength);
    for (let i = startSample; i < endSample && i < totalLength; i++) {
        samples[i] = amplitude * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate);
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

    it('detects simultaneous 40 Hz sub-bass masking at 48 kHz', () => {
        const length = SAMPLE_RATE;
        const kick = makeBuffer([sineSegment(40, length, 0, length, 0.5)]);
        const sub = makeBuffer([sineSegment(40, length, 0, length, 0.4)]);

        const result = analyzeCrossTrackMasking({
            tracks: [
                { trackId: 'kick', name: 'Kick', buffer: kick },
                { trackId: 'sub', name: 'Sub Bass', buffer: sub },
            ],
        });

        expect(result.conflicts.some((c) => c.bandCenterHz === 40)).toBe(true);
    });

    it('sorts multiple conflicts descending by overlapScore and respects maxConflicts truncation', () => {
        const length = SAMPLE_RATE;
        const multiA = new Float32Array(length);
        const multiB = new Float32Array(length);
        for (let i = 0; i < length; i++) {
            const t = i / SAMPLE_RATE;
            multiA[i] =
                0.5 * Math.sin(2 * Math.PI * 250 * t) +
                0.3 * Math.sin(2 * Math.PI * 1000 * t) +
                0.2 * Math.sin(2 * Math.PI * 4000 * t);
            multiB[i] =
                0.45 * Math.sin(2 * Math.PI * 250 * t) +
                0.25 * Math.sin(2 * Math.PI * 1000 * t) +
                0.15 * Math.sin(2 * Math.PI * 4000 * t);
        }

        const full = analyzeCrossTrackMasking({
            tracks: [
                { trackId: 'a', name: 'A', buffer: makeBuffer([multiA]) },
                { trackId: 'b', name: 'B', buffer: makeBuffer([multiB]) },
            ],
        });
        expect(full.conflicts.length).toBeGreaterThanOrEqual(3);
        for (let i = 1; i < full.conflicts.length; i++) {
            expect(full.conflicts[i - 1]!.overlapScore).toBeGreaterThanOrEqual(full.conflicts[i]!.overlapScore);
        }

        const truncated = analyzeCrossTrackMasking({
            tracks: [
                { trackId: 'a', name: 'A', buffer: makeBuffer([multiA]) },
                { trackId: 'b', name: 'B', buffer: makeBuffer([multiB]) },
            ],
            maxConflicts: 2,
        });
        expect(truncated.conflicts).toHaveLength(2);
        expect(truncated.conflicts).toEqual(full.conflicts.slice(0, 2));
    });

    it('detects simultaneous masking across mismatched sample rates (48 kHz vs 44.1 kHz)', () => {
        const track48 = makeBuffer([sineSegment(1000, 48000, 0, 48000, 0.5, 48000)], 48000);
        const track44 = makeBuffer([sineSegment(1000, 44100, 0, 44100, 0.4, 44100)], 44100);

        const result = analyzeCrossTrackMasking({
            tracks: [
                { trackId: 'sr48', name: 'Track 48k', buffer: track48 },
                { trackId: 'sr44', name: 'Track 44.1k', buffer: track44 },
            ],
        });

        expect(result.conflicts.some((c) => c.bandCenterHz === 1000)).toBe(true);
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
        const firstHalf = makeBuffer([sineSegment(1000, length, 0, SAMPLE_RATE - 8192, 0.5)]);
        const secondHalf = makeBuffer([sineSegment(1000, length, SAMPLE_RATE + 8192, length, 0.5)]);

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
