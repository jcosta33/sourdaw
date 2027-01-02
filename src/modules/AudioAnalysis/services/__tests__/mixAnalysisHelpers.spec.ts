import { describe, it, expect } from 'vitest';

import { type FrequencyBand } from '../../models/MixComparisonTypes';
import {
    type DetectIssuesInput,
    type FrequencyBands,
    type GenerateSuggestionsInput,
    type MixEvidenceStatus,
    type MixMeasurementRange,
    SILENCE_FLOOR_DB,
    computePinkNormalizedBands,
    detectIssues,
    generateSuggestions,
} from '../../services/mixAnalysisHelpers';
import { measureRenderSpectrum } from '../agentObjectiveAnalysis/measureRenderSpectrum';

const SAMPLE_RATE = 48_000;

const measuredRange: MixMeasurementRange = {
    startBeat: 0,
    endBeat: 16,
    durationSeconds: 8,
    truncated: false,
};

const measured = {
    status: { availability: 'measured', provenance: 'offline-render', range: measuredRange },
} as const;

const insufficientStatuses: Array<Extract<MixEvidenceStatus, { availability: 'insufficient' }>> = [
    { availability: 'insufficient', reason: 'no-clips', provenance: 'offline-render', range: null },
    { availability: 'insufficient', reason: 'no-signal', provenance: 'offline-render', range: measuredRange },
    { availability: 'insufficient', reason: 'render-busy', provenance: 'offline-render', range: measuredRange },
    { availability: 'insufficient', reason: 'render-failed', provenance: 'offline-render', range: measuredRange },
    { availability: 'insufficient', reason: 'stale-revision', provenance: 'offline-render', range: measuredRange },
];

const allBands = (db: number): FrequencyBands => ({
    sub: db,
    bass: db,
    lowMid: db,
    mid: db,
    highMid: db,
    high: db,
});

function idealPinkBandEnergy(): Record<FrequencyBand, number> {
    const totalOctaves = Math.log2(20000 / 20);
    return {
        sub: Math.log2(60 / 20) / totalOctaves,
        bass: Math.log2(250 / 60) / totalOctaves,
        'low-mid': Math.log2(500 / 250) / totalOctaves,
        mid: Math.log2(2000 / 500) / totalOctaves,
        'high-mid': Math.log2(4000 / 2000) / totalOctaves,
        presence: Math.log2(8000 / 4000) / totalOctaves,
        air: Math.log2(20000 / 8000) / totalOctaves,
    };
}

function synthesizePinkNoise(length: number, sampleRate = SAMPLE_RATE): Float32Array {
    let seed = 0x12345678;
    const nextUniform = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return (seed / 0xffffffff) * 2 - 1;
    };

    // Paul Kellet pink-noise filter (-3 dB/octave), warmed up before capture.
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    const warmup = 4096;
    const out = new Float32Array(length);

    for (let i = 0; i < warmup + length; i++) {
        const white = nextUniform();
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.969 * b2 + white * 0.153852;
        b3 = 0.8665 * b3 + white * 0.3104856;
        b4 = 0.55 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.016898;
        const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.04;
        b6 = white * 0.115926;
        if (i >= warmup) {
            out[i - warmup] = pink;
        }
    }

    // Keep sampleRate parameter explicitly referenced for clarity across callers.
    if (sampleRate <= 0) {
        throw new RangeError('sampleRate must be positive');
    }
    return out;
}

function synthesizeSummedSines(
    partials: ReadonlyArray<{ hz: number; amplitude: number }>,
    length: number,
    sampleRate = SAMPLE_RATE
): Float32Array {
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        let sum = 0;
        for (const { hz, amplitude } of partials) {
            sum += amplitude * Math.sin((2 * Math.PI * hz * i) / sampleRate);
        }
        out[i] = sum;
    }
    return out;
}

function rmsDbOf(samples: Float32Array): number {
    let sumSquares = 0;
    for (let i = 0; i < samples.length; i++) {
        const sample = samples[i] ?? 0;
        sumSquares += sample * sample;
    }
    const rms = Math.sqrt(sumSquares / samples.length);
    return rms > 0 ? 20 * Math.log10(rms) : SILENCE_FLOOR_DB;
}

describe('mixAnalysisHelpers', () => {
    describe('computePinkNormalizedBands', () => {
        it('returns identical levels equal to referenceRmsDb for ideal pink-noise shares', () => {
            const bands = computePinkNormalizedBands(idealPinkBandEnergy(), -14);

            expect(bands.sub).toBeCloseTo(-14, 6);
            expect(bands.bass).toBeCloseTo(-14, 6);
            expect(bands.lowMid).toBeCloseTo(-14, 6);
            expect(bands.mid).toBeCloseTo(-14, 6);
            expect(bands.highMid).toBeCloseTo(-14, 6);
            expect(bands.high).toBeCloseTo(-14, 6);
        });

        it('returns all null bands when bandEnergy is null', () => {
            expect(computePinkNormalizedBands(null, -14)).toEqual({
                sub: null,
                bass: null,
                lowMid: null,
                mid: null,
                highMid: null,
                high: null,
            });
        });

        it('clamps zero or non-finite band shares to SILENCE_FLOOR_DB', () => {
            const bandEnergy = { ...idealPinkBandEnergy(), sub: 0, air: Number.NaN };
            const bands = computePinkNormalizedBands(bandEnergy, -14);

            expect(bands.sub).toBe(SILENCE_FLOOR_DB);
            expect(bands.high).toBe(SILENCE_FLOOR_DB);
            expect(bands.mid).toBeCloseTo(-14, 6);
        });
    });

    describe('real DSP pink-noise calibration', () => {
        it('resolves sub (20–60 Hz) and emits no muddy or harsh warning for neutral pink noise', () => {
            const pink = synthesizePinkNoise(SAMPLE_RATE * 2, SAMPLE_RATE);
            const spectrum = measureRenderSpectrum({ channels: [pink], length: pink.length, sampleRate: SAMPLE_RATE });
            expect(spectrum).not.toBeNull();

            const rmsDb = rmsDbOf(pink);
            const bands = computePinkNormalizedBands(spectrum!.bandEnergy, rmsDb);

            expect(bands.sub).not.toBeNull();
            expect(Number.isFinite(bands.sub!)).toBe(true);

            const issues = detectIssues({
                ...measured,
                masterLevels: { peakDb: -6, rmsDb, loudnessLufs: -18 },
                bands,
                trackLevels: [],
            });

            expect(issues.some((issue) => issue.message.includes('muddy'))).toBe(false);
            expect(issues.some((issue) => issue.message.includes('harsh'))).toBe(false);
        });

        it('detects genuinely muddy material through real FFT + pink calibration', () => {
            const muddy = synthesizeSummedSines(
                [
                    { hz: 45, amplitude: 0.35 },
                    { hz: 120, amplitude: 0.35 },
                    { hz: 1000, amplitude: 0.02 },
                    { hz: 10000, amplitude: 0.02 },
                ],
                SAMPLE_RATE * 2
            );
            const spectrum = measureRenderSpectrum({
                channels: [muddy],
                length: muddy.length,
                sampleRate: SAMPLE_RATE,
            });
            expect(spectrum).not.toBeNull();

            const rmsDb = rmsDbOf(muddy);
            const bands = computePinkNormalizedBands(spectrum!.bandEnergy, rmsDb);
            const issues = detectIssues({
                ...measured,
                masterLevels: { peakDb: -6, rmsDb, loudnessLufs: -14 },
                bands,
                trackLevels: [],
            });

            expect(issues.some((issue) => issue.message.includes('muddy'))).toBe(true);
        });

        it('detects genuinely harsh material through real FFT + pink calibration', () => {
            const harsh = synthesizeSummedSines(
                [
                    { hz: 1000, amplitude: 0.04 },
                    { hz: 3500, amplitude: 0.4 },
                ],
                SAMPLE_RATE * 2
            );
            const spectrum = measureRenderSpectrum({
                channels: [harsh],
                length: harsh.length,
                sampleRate: SAMPLE_RATE,
            });
            expect(spectrum).not.toBeNull();

            const rmsDb = rmsDbOf(harsh);
            const bands = computePinkNormalizedBands(spectrum!.bandEnergy, rmsDb);
            const issues = detectIssues({
                ...measured,
                masterLevels: { peakDb: -6, rmsDb, loudnessLufs: -14 },
                bands,
                trackLevels: [],
            });

            expect(issues.some((issue) => issue.message.includes('harsh'))).toBe(true);
        });
    });

    describe('detectIssues', () => {
        it('detects clipping tracks as critical issues in dBTP', () => {
            const input: DetectIssuesInput = {
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -20, loudnessLufs: -18 },
                bands: allBands(-40),
                trackLevels: [
                    {
                        trackId: 't1',
                        trackName: 'Drums',
                        peakDb: 1.5,
                        rmsDb: -10,
                        loudnessLufs: -11,
                        isClipping: true,
                        isMuted: false,
                        isSoloed: false,
                    },
                ],
            };

            const issues = detectIssues(input);
            expect(issues).toHaveLength(1);
            expect(issues[0]).toEqual({
                severity: 'critical',
                category: 'level',
                message: 'Drums is clipping at 1.5 dBTP',
                trackId: 't1',
            });
        });

        it('warns about hot master true peak in dBTP', () => {
            const input: DetectIssuesInput = {
                ...measured,
                masterLevels: { peakDb: -1, rmsDb: -15, loudnessLufs: -14 },
                bands: allBands(-40),
                trackLevels: [],
            };

            const issues = detectIssues(input);
            expect(issues).toHaveLength(1);
            expect(issues[0]).toEqual({
                severity: 'warning',
                category: 'level',
                message: 'Master true peak is -1.0 dBTP — low headroom',
            });
        });

        it('warns about muddy mixes (lows >> highs)', () => {
            const input: DetectIssuesInput = {
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -15, loudnessLufs: -14 },
                bands: { sub: -10, bass: -10, lowMid: -40, mid: -40, highMid: -40, high: -40 },
                trackLevels: [],
            };

            const issues = detectIssues(input);
            expect(issues).toHaveLength(1);
            expect(issues[0]!.message).toContain('muddy');
        });

        it('triggers muddy on high-passed muddy mixes and avoids false positives on dark-but-balanced mixes', () => {
            const highPassedMuddy = detectIssues({
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -15, loudnessLufs: -14 },
                bands: { sub: -100, bass: -10, lowMid: -20, mid: -30, highMid: -30, high: -30 },
                trackLevels: [],
            });
            expect(highPassedMuddy.some((issue) => issue.message.includes('muddy'))).toBe(true);

            const darkBalanced = detectIssues({
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -15, loudnessLufs: -14 },
                bands: { sub: -20, bass: -20, lowMid: -20, mid: -20, highMid: -20, high: -100 },
                trackLevels: [],
            });
            expect(darkBalanced.some((issue) => issue.message.includes('muddy'))).toBe(false);
        });

        it('withholds the muddy comparison when a compared band was unresolvable', () => {
            const input: DetectIssuesInput = {
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -15, loudnessLufs: -14 },
                bands: { sub: null, bass: -10, lowMid: -40, mid: -40, highMid: -40, high: -40 },
                trackLevels: [],
            };

            expect(detectIssues(input)).toHaveLength(0);
        });

        it('warns about harsh mixes (highMids >> mids)', () => {
            const input: DetectIssuesInput = {
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -15, loudnessLufs: -14 },
                bands: { sub: -40, bass: -40, lowMid: -40, mid: -40, highMid: -10, high: -40 },
                trackLevels: [],
            };

            const issues = detectIssues(input);
            expect(issues).toHaveLength(1);
            expect(issues[0]!.message).toContain('harsh');
        });

        it('reports muted tracks as info issues', () => {
            const input: DetectIssuesInput = {
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -15, loudnessLufs: -14 },
                bands: allBands(-40),
                trackLevels: [
                    {
                        trackId: 't1',
                        trackName: 'Pad',
                        peakDb: SILENCE_FLOOR_DB,
                        rmsDb: SILENCE_FLOOR_DB,
                        loudnessLufs: null,
                        isClipping: false,
                        isMuted: true,
                        isSoloed: false,
                    },
                ],
            };

            const issues = detectIssues(input);
            expect(issues).toEqual([
                {
                    severity: 'info',
                    category: 'level',
                    message: 'Pad is muted',
                    trackId: 't1',
                },
            ]);
        });

        it('detects large volume discrepancies between active tracks', () => {
            const input: DetectIssuesInput = {
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -15, loudnessLufs: -14 },
                bands: allBands(-40),
                trackLevels: [
                    {
                        trackId: 't1',
                        trackName: 'Loud',
                        peakDb: -5,
                        rmsDb: -10,
                        loudnessLufs: -12,
                        isClipping: false,
                        isMuted: false,
                        isSoloed: false,
                    },
                    {
                        trackId: 't2',
                        trackName: 'Quiet',
                        peakDb: -30,
                        rmsDb: -40,
                        loudnessLufs: -38,
                        isClipping: false,
                        isMuted: false,
                        isSoloed: false,
                    },
                ],
            };

            const issues = detectIssues(input);
            expect(issues).toHaveLength(1);
            expect(issues[0]!.message).toContain('differ by 25.0 dB');
            expect(issues[0]!.message).toContain('Loud vs Quiet');
        });

        it('identifies all 5 insufficient evidence reasons explicitly instead of reporting mix issues', () => {
            for (const status of insufficientStatuses) {
                const issues = detectIssues({
                    status,
                    masterLevels: { peakDb: SILENCE_FLOOR_DB, rmsDb: SILENCE_FLOOR_DB, loudnessLufs: null },
                    bands: allBands(SILENCE_FLOOR_DB),
                    trackLevels: [],
                });
                expect(issues).toHaveLength(1);
                expect(issues[0]!.severity).toBe('info');
                expect(issues[0]!.message).toMatch(/no mix evidence was measured|silent or muted/u);
            }
        });
    });

    describe('generateSuggestions', () => {
        it('suggests gain reduction for clipping tracks', () => {
            const input: GenerateSuggestionsInput = {
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -20, loudnessLufs: -18 },
                bands: allBands(-40),
                trackLevels: [
                    {
                        trackId: 't1',
                        trackName: 'Drums',
                        peakDb: 1.5,
                        rmsDb: -10,
                        loudnessLufs: -11,
                        isClipping: true,
                        isMuted: false,
                        isSoloed: false,
                    },
                ],
                issues: [],
            };

            const suggestions = generateSuggestions(input);
            expect(suggestions[0]).toBe('Drums is clipping — reduce gain by at least 2.0 dB');
        });

        it('suggests master gain reduction when hot', () => {
            const input: GenerateSuggestionsInput = {
                ...measured,
                masterLevels: { peakDb: -1, rmsDb: -15, loudnessLufs: -14 },
                bands: allBands(-40),
                trackLevels: [],
                issues: [],
            };

            const suggestions = generateSuggestions(input);
            expect(suggestions[0]).toBe(
                'Master is hot at -1.0 dBTP — reduce by 5.0 dB to leave headroom for mastering'
            );
        });

        it('suggests high-pass filter when muddy', () => {
            const input: GenerateSuggestionsInput = {
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -15, loudnessLufs: -14 },
                bands: { sub: -10, bass: -10, lowMid: -40, mid: -40, highMid: -40, high: -40 },
                trackLevels: [],
                issues: [],
            };

            const suggestions = generateSuggestions(input);
            expect(suggestions[0]).toContain('high-pass filter');
        });

        it('suggests gentle cuts when harsh', () => {
            const input: GenerateSuggestionsInput = {
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -15, loudnessLufs: -14 },
                bands: { sub: -40, bass: -40, lowMid: -40, mid: -40, highMid: -10, high: -40 },
                trackLevels: [],
                issues: [],
            };

            const suggestions = generateSuggestions(input);
            expect(suggestions[0]).toContain('tame harshness');
        });

        it('compliments the mix when no issues found', () => {
            const input: GenerateSuggestionsInput = {
                ...measured,
                masterLevels: { peakDb: -5, rmsDb: -15, loudnessLufs: -14 },
                bands: allBands(-40),
                trackLevels: [],
                issues: [],
            };

            const suggestions = generateSuggestions(input);
            expect(suggestions[0]).toBe('Mix has good frequency balance and healthy levels');
        });

        it('never calls any insufficient measurement healthy', () => {
            for (const status of insufficientStatuses) {
                const issues = detectIssues({
                    status,
                    masterLevels: { peakDb: SILENCE_FLOOR_DB, rmsDb: SILENCE_FLOOR_DB, loudnessLufs: null },
                    bands: allBands(SILENCE_FLOOR_DB),
                    trackLevels: [],
                });
                const suggestions = generateSuggestions({
                    status,
                    masterLevels: { peakDb: SILENCE_FLOOR_DB, rmsDb: SILENCE_FLOOR_DB, loudnessLufs: null },
                    bands: allBands(SILENCE_FLOOR_DB),
                    trackLevels: [],
                    issues,
                });

                expect(suggestions).not.toContain('Mix has good frequency balance and healthy levels');
                expect(suggestions[0]!.length).toBeGreaterThan(0);
            }
        });
    });
});
