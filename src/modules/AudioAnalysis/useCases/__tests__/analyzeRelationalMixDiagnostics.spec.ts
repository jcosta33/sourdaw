import { describe, expect, it } from 'vitest';

import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';

import { analyzeRelationalMixDiagnostics } from '../analyzeRelationalMixDiagnostics';

const SAMPLE_RATE = 48000;

function makeBuffer(channels: readonly Float32Array[], sampleRate = SAMPLE_RATE): AudioBuffer {
    const length = channels[0]?.length ?? 0;
    const buffer = MockAudioBuffer.create(channels.length, length, sampleRate);
    for (const [index, samples] of channels.entries()) {
        buffer.getChannelData(index).set(samples);
    }
    return buffer;
}

function twoSectionTone(freqHz: number, verseAmp: number, chorusAmp: number): Float32Array {
    const length = SAMPLE_RATE * 2;
    const samples = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        const amp = i < SAMPLE_RATE ? verseAmp : chorusAmp;
        samples[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE);
    }
    return samples;
}

function sineChannel(freqHz: number, length: number, amplitude: number): Float32Array {
    const samples = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        samples[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE);
    }
    return samples;
}

describe('analyzeRelationalMixDiagnostics', () => {
    it('measures Verse-vs-Chorus loudness contrast, relative loudness ranking, pan spread, and low-end mono warnings', () => {
        const length = SAMPLE_RATE * 2;
        const vocalCh = twoSectionTone(1000, 0.15, 0.6);
        const wideBassL = twoSectionTone(60, 0.3, 0.4);
        const wideBassR = new Float32Array(length);
        for (let i = 0; i < length; i++) {
            wideBassR[i] = -(wideBassL[i] ?? 0);
        }
        const monoBassCh = twoSectionTone(60, 0.1, 0.15);

        const wideHiL = twoSectionTone(4000, 0.02, 0.02);
        const wideHiR = new Float32Array(length);
        for (let i = 0; i < length; i++) {
            wideHiR[i] = -(wideHiL[i] ?? 0);
        }

        const masterCh = new Float32Array(length);
        for (let i = 0; i < length; i++) {
            masterCh[i] = 0.5 * ((vocalCh[i] ?? 0) + (monoBassCh[i] ?? 0));
        }

        const result = analyzeRelationalMixDiagnostics({
            tracks: [
                {
                    trackId: 'mono-bass',
                    name: 'Mono Bass',
                    role: 'bass',
                    pan: 0,
                    gainDb: -3,
                    sendCount: 0,
                    buffer: makeBuffer([monoBassCh, monoBassCh]),
                },
                {
                    trackId: 'vocal',
                    name: 'Lead Vocal',
                    role: 'vocal',
                    pan: -0.4,
                    gainDb: 0,
                    sendCount: 2,
                    buffer: makeBuffer([vocalCh, vocalCh]),
                },
                {
                    trackId: 'wide-bass',
                    name: 'Wide Sub',
                    role: 'bass',
                    pan: 0.5,
                    gainDb: -1,
                    sendCount: 1,
                    buffer: makeBuffer([wideBassL, wideBassR]),
                },
                {
                    trackId: 'wide-hi',
                    name: 'Wide Shaker',
                    role: 'percussion',
                    buffer: makeBuffer([wideHiL, wideHiR]),
                },
            ],
            masterBuffer: makeBuffer([masterCh, masterCh]),
            sections: [
                { sectionId: 'verse', label: 'Verse', startSec: 0, endSec: 1 },
                { sectionId: 'chorus', label: 'Chorus', startSec: 1, endSec: 2 },
            ],
        });

        // Section loudness contrast on Lead Vocal: Chorus louder than Verse
        const vocal = result.tracks.find((t) => t.trackId === 'vocal')!;
        const verse = vocal.sections.find((s) => s.sectionId === 'verse')!;
        const chorus = vocal.sections.find((s) => s.sectionId === 'chorus')!;
        expect(verse.silent).toBe(false);
        expect(chorus.silent).toBe(false);
        expect(chorus.rmsDbfs!).toBeGreaterThan(verse.rmsDbfs! + 10);
        expect(chorus.deltaFromTrackRmsDb!).toBeGreaterThan(verse.deltaFromTrackRmsDb!);
        expect(chorus.crestFactorDb).not.toBeNull();

        // Loudness ranking uses uniform LUFS scale and exact expected order
        expect(result.mixBalance.loudnessRankingMetric).toBe('lufs');
        expect(result.mixBalance.loudnessRanking.slice(0, 3).map((e) => e.trackId)).toEqual([
            'vocal',
            'wide-bass',
            'mono-bass',
        ]);
        expect(result.mixBalance.loudnessRanking[0]!.relativeToLoudestDb).toBe(0);
        expect(result.mixBalance.loudnessRanking[1]!.relativeToLoudestDb).toBeLessThan(0);

        // Pan spread summary
        expect(result.mixBalance.panSpread).toEqual({
            leftCount: 1,
            centerCount: 1,
            rightCount: 1,
            minPan: -0.4,
            maxPan: 0.5,
            averagePan: expect.closeTo(0.1 / 3, 6),
        });

        // Low-end mono warnings: fires on wide-bass, NOT on mono-bass or wide-hi (4 kHz only)
        const warnedIds = result.mixBalance.lowEndMonoWarnings.map((w) => w.trackId);
        expect(warnedIds).toContain('wide-bass');
        expect(warnedIds).not.toContain('mono-bass');
        expect(warnedIds).not.toContain('wide-hi');

        // Master buffer measured
        expect(result.mixBalance.master).not.toBeNull();
        expect(result.mixBalance.master!.silent).toBe(false);
        expect(result.mixBalance.master!.sections).toHaveLength(2);

        // Clean JSON round-trip with no NaN/Infinity or AudioBuffer handles
        const json = JSON.stringify(result);
        expect(json).not.toContain('NaN');
        expect(json).not.toContain('Infinity');
        expect(json).not.toContain('getChannelData');
        expect(JSON.parse(json)).toEqual(result);
    });

    it('falls back to uniform RMS ranking when any non-silent track lacks integrated LUFS', () => {
        const ampMinus20 = 10 ** (-20 / 20);
        const ampMinus19 = 10 ** (-19 / 20);
        const longTrack = sineChannel(1000, SAMPLE_RATE, ampMinus20); // 1.0 s -> has LUFS
        const shortLouderTrack = sineChannel(1000, Math.round(SAMPLE_RATE * 0.3), ampMinus19); // 0.3 s -> LUFS is null

        const result = analyzeRelationalMixDiagnostics({
            tracks: [
                { trackId: 'long-quieter', name: 'Long Quieter', buffer: makeBuffer([longTrack]) },
                { trackId: 'short-louder', name: 'Short Louder', buffer: makeBuffer([shortLouderTrack]) },
            ],
        });

        expect(result.mixBalance.loudnessRankingMetric).toBe('rms');
        expect(result.mixBalance.loudnessRanking.map((e) => e.trackId)).toEqual(['short-louder', 'long-quieter']);
        expect(result.mixBalance.loudnessRanking[0]!.relativeToLoudestDb).toBe(0);
        expect(result.mixBalance.loudnessRanking[1]!.relativeToLoudestDb).toBeLessThan(0);
    });

    it('returns null master when masterBuffer is omitted', () => {
        const result = analyzeRelationalMixDiagnostics({
            tracks: [
                {
                    trackId: 't1',
                    name: 'Track 1',
                    buffer: makeBuffer([twoSectionTone(440, 0.2, 0.2)]),
                },
            ],
        });

        expect(result.mixBalance.master).toBeNull();
        expect(result.mixBalance.loudnessRanking).toHaveLength(1);
    });
});
