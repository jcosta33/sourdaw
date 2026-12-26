import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { digest } from '#/utils/canonicalDigest';

import { type BriefReading } from '../../models/BriefReading';
import { type ProjectContext, type ProjectContextTrack } from '../../models/ProjectContext';
import { digestScheduledVibeRunPlan } from '../../validators/digestScheduledVibeRunPlan';
import { COMPARED_QUALITY_WORDS } from '../readComparedQualityWords';
import { describeBriefReadings } from '../vibeRun/describeBriefReadings';
import { describeRePreviewedBriefReadings } from '../vibeRun/describeRePreviewedBriefReadings';
import { describeUnmatchedMixQualities } from '../vibeRun/describeUnmatchedMixQualities';
import { describeVibeRunSummary } from '../vibeRun/describeVibeRunSummary';
import { readUnmatchedMixQualities } from '../vibeRun/readUnmatchedMixQualities';

registerDeviceEnginePorts();

function track(id: string, name: string, parts: Partial<ProjectContextTrack> = {}): ProjectContextTrack {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 1,
        pan: 0,
        automationMode: 'read',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        ...parts,
    };
}

function makeContext(parts: Partial<ProjectContext> = {}): ProjectContext {
    return {
        tempo: 120,
        timeSignature: [4, 4],
        isPlaying: false,
        isRecording: false,
        isLooping: false,
        loopStart: 0,
        loopEnd: 16,
        punchInEnabled: false,
        punchInBeat: 0,
        punchOutBeat: 16,
        metronomeEnabled: false,
        metronomeVolume: 0.5,
        masterGain: 0.8,
        tracks: [
            track('vocal', 'Vocal', {
                canonicalRole: { role: 'vocal', source: 'track-name', evidence: 'Vocal' },
            }),
            track('drums', 'Drums', {
                canonicalRole: { role: 'drums', source: 'track-name', evidence: 'Drums' },
            }),
            track('bass', 'Bass', {
                canonicalRole: { role: 'bass', source: 'track-name', evidence: 'Bass' },
            }),
        ],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'arrange',
        playheadPosition: 0,
        ...parts,
    };
}

const sampleReading: BriefReading = {
    id: 'reading-1',
    name: 'Gentle saturation',
    descriptors: ['warm'],
    plan: {
        batches: [],
        planDigest: 'digest-1',
        trackNames: {},
        constraintReading: { constraints: [], unsupported: [] },
    },
};

describe('readUnmatchedMixQualities', () => {
    it('reports unmatched qualities in order and deduplicated while ignoring catalog terms', () => {
        const context = makeContext();

        expect(readUnmatchedMixQualities({ prompt: 'make it louder and punchier', context })).toEqual(['louder']);
        expect(readUnmatchedMixQualities({ prompt: 'make it louder, cleaner, and louder', context })).toEqual([
            'louder',
            'cleaner',
        ]);
        expect(readUnmatchedMixQualities({ prompt: 'make it cleaner and louder', context })).toEqual([
            'cleaner',
            'louder',
        ]);
        expect(readUnmatchedMixQualities({ prompt: 'make it louder and quieter', context })).toEqual([
            'louder',
            'quieter',
        ]);
    });

    it('consumes catalog descriptor terms including multi-word, hyphenated, and less-forms', () => {
        const context = makeContext();

        expect(readUnmatchedMixQualities({ prompt: 'make it less muddy and less bright', context })).toEqual([]);
        expect(readUnmatchedMixQualities({ prompt: 'make it have more punch and feel fuller', context })).toEqual([]);
        expect(readUnmatchedMixQualities({ prompt: 'make it lo-fi', context })).toEqual([]);
        expect(readUnmatchedMixQualities({ prompt: 'make it lo fi', context })).toEqual([]);
        expect(readUnmatchedMixQualities({ prompt: 'make it lofi', context })).toEqual([]);
        expect(readUnmatchedMixQualities({ prompt: 'make it punchier and cleaner', context })).toEqual(['cleaner']);
    });

    it('detects every non-control word from COMPARED_QUALITY_WORDS and skips volume/level', () => {
        const context = makeContext();
        const unmatchedCompared = [
            'loud',
            'louder',
            'loudness',
            'quiet',
            'quieter',
            'soft',
            'softer',
            'dull',
            'duller',
            'narrow',
            'narrower',
            'dynamic',
            'dynamics',
            'compressed',
        ];

        expect(COMPARED_QUALITY_WORDS.loudness).toContain('volume');
        expect(COMPARED_QUALITY_WORDS.loudness).toContain('level');
        expect(readUnmatchedMixQualities({ prompt: 'make it match the volume and level', context })).toEqual([]);
        for (const word of unmatchedCompared) {
            expect(readUnmatchedMixQualities({ prompt: `make the mix ${word}`, context })).toEqual([word]);
        }
    });

    it('handles make-slot comparatives, more <word>, degree words, and prepositional tails', () => {
        const context = makeContext();

        expect(readUnmatchedMixQualities({ prompt: 'make the whole mix sound a little bit cleaner', context })).toEqual(
            ['cleaner']
        );
        expect(readUnmatchedMixQualities({ prompt: 'make this mix punchier and cleaner', context })).toEqual([
            'cleaner',
        ]);
        expect(
            readUnmatchedMixQualities({ prompt: 'make this song feel even more spacious for the chorus', context })
        ).toEqual(['spacious']);
        expect(readUnmatchedMixQualities({ prompt: 'make it more punchy', context })).toEqual([]);
        expect(readUnmatchedMixQualities({ prompt: 'make it more radio-ready and punchier', context })).toEqual([
            'radio-ready',
        ]);
        expect(readUnmatchedMixQualities({ prompt: 'make it more lo-fi and louder', context })).toEqual(['louder']);
        expect(readUnmatchedMixQualities({ prompt: 'make it more like a live room', context })).toEqual([]);
        expect(
            readUnmatchedMixQualities({ prompt: 'Make this record feel like a rainy late-night drive.', context })
        ).toEqual([]);
    });

    it('ignores non-quality comparatives', () => {
        const context = makeContext();

        expect(
            readUnmatchedMixQualities({
                prompt: 'make it better, earlier, later, higher, and lower',
                context,
            })
        ).toEqual([]);
        expect(readUnmatchedMixQualities({ prompt: 'make it wetter and drier', context })).toEqual([]);
    });

    it('respects negation, keep clauses, inline splits, less reductions, and fresh imperatives', () => {
        const context = makeContext();

        expect(readUnmatchedMixQualities({ prompt: "make this mix warmer but don't make it louder", context })).toEqual(
            []
        );
        expect(
            readUnmatchedMixQualities({ prompt: "make it punchier, don't make it louder or harsher", context })
        ).toEqual([]);
        expect(readUnmatchedMixQualities({ prompt: 'make it louder and not wider', context })).toEqual(['louder']);
        expect(readUnmatchedMixQualities({ prompt: 'make it louder without clipping', context })).toEqual(['louder']);
        expect(
            readUnmatchedMixQualities({ prompt: 'keep the vocal intimate and make it louder and punchier', context })
        ).toEqual(['louder']);
        expect(readUnmatchedMixQualities({ prompt: 'make it less loud and less punchy', context })).toEqual([]);
        expect(readUnmatchedMixQualities({ prompt: 'make it less harsh and cleaner', context })).toEqual(['cleaner']);
        expect(readUnmatchedMixQualities({ prompt: 'make it louder, without clipping, and cleaner', context })).toEqual(
            ['louder', 'cleaner']
        );
        expect(readUnmatchedMixQualities({ prompt: 'make it louder, not wider, and cleaner', context })).toEqual([
            'louder',
            'cleaner',
        ]);
        expect(
            readUnmatchedMixQualities({ prompt: 'make it louder, not wider, and cleaner and bigger', context })
        ).toEqual(['louder', 'cleaner', 'bigger']);
        expect(
            readUnmatchedMixQualities({ prompt: 'make it louder, not wider, and cleaner and not harsher', context })
        ).toEqual(['louder', 'cleaner']);
        expect(readUnmatchedMixQualities({ prompt: 'make it louder, never harsher, but cleaner', context })).toEqual([
            'louder',
            'cleaner',
        ]);
        expect(readUnmatchedMixQualities({ prompt: 'make it louder without clipping, and cleaner', context })).toEqual([
            'louder',
            'cleaner',
        ]);
        expect(
            readUnmatchedMixQualities({ prompt: 'make it louder, instead of brighter, and cleaner', context })
        ).toEqual(['louder', 'cleaner']);
        expect(readUnmatchedMixQualities({ prompt: 'make it louder and not brighter and harsher', context })).toEqual([
            'louder',
        ]);
        expect(
            readUnmatchedMixQualities({ prompt: "make it louder, don't make it wider, and harsher", context })
        ).toEqual(['louder']);
        expect(
            readUnmatchedMixQualities({
                prompt: "make it louder, don't make it wider, not brighter, and harsher",
                context,
            })
        ).toEqual(['louder']);
        expect(readUnmatchedMixQualities({ prompt: "don't make it wider, not brighter, and louder", context })).toEqual(
            []
        );
        expect(readUnmatchedMixQualities({ prompt: 'make it warmer, not louder but punchier', context })).toEqual([]);
        expect(
            readUnmatchedMixQualities({ prompt: 'make it louder, never harsher, but not brighter', context })
        ).toEqual(['louder']);
        expect(readUnmatchedMixQualities({ prompt: 'make it louder, not wider, and not brighter', context })).toEqual([
            'louder',
        ]);
        expect(
            readUnmatchedMixQualities({
                prompt: "don't make it louder, keep the bass tight, and make it cleaner",
                context,
            })
        ).toEqual(['cleaner']);
        expect(readUnmatchedMixQualities({ prompt: 'make it punchier, not louder or harsher', context })).toEqual([]);
        expect(readUnmatchedMixQualities({ prompt: 'make it punchier instead of louder', context })).toEqual([]);
        expect(readUnmatchedMixQualities({ prompt: 'make it louder, instead of brighter', context })).toEqual([
            'louder',
        ]);
        expect(readUnmatchedMixQualities({ prompt: 'make it dynamic and cleaner', context })).toEqual([
            'dynamic',
            'cleaner',
        ]);
        expect(readUnmatchedMixQualities({ prompt: 'make it quiet and cleaner', context })).toEqual([
            'quiet',
            'cleaner',
        ]);
        expect(readUnmatchedMixQualities({ prompt: 'make it loud and cleaner', context })).toEqual(['loud', 'cleaner']);
    });

    it('masks track names, quoted text, constraint clauses, and keeps words when quotes are unclosed', () => {
        const namedContext = makeContext({
            tracks: [track('loud-track', 'Louder Keys'), track('vocal', 'Vocal')],
        });

        expect(
            readUnmatchedMixQualities({ prompt: 'make the Louder Keys track warmer', context: namedContext })
        ).toEqual([]);
        expect(
            readUnmatchedMixQualities({ prompt: 'make it sound like "Louder Than Bombs"', context: namedContext })
        ).toEqual([]);
        expect(
            readUnmatchedMixQualities({
                prompt: "make it warmer and don't let the vocal get louder",
                context: namedContext,
            })
        ).toEqual([]);
        expect(
            readUnmatchedMixQualities({ prompt: "make it louder 'cause it sounds quiet", context: namedContext })
        ).toEqual(['louder', 'quiet']);
    });
});

describe('describeUnmatchedMixQualities', () => {
    it('formats 0, 1, 2, and 3 qualities plainly', () => {
        expect(describeUnmatchedMixQualities([])).toBeNull();
        expect(describeUnmatchedMixQualities(['louder'])).toBe('No recipe for "louder": nothing was planned for it.');
        expect(describeUnmatchedMixQualities(['louder', 'cleaner'])).toBe(
            'No recipe for "louder" and "cleaner": nothing was planned for them.'
        );
        expect(describeUnmatchedMixQualities(['louder', 'wider', 'cleaner'])).toBe(
            'No recipe for "louder", "wider" and "cleaner": nothing was planned for them.'
        );
    });
});

describe('digestScheduledVibeRunPlan', () => {
    it('keeps the original digest when unmatchedQualities is omitted and binds it when present', () => {
        const base = {
            briefRevision: 2,
            batches: [{ id: 'batch-1' }],
            initialDigest: 'initial-digest',
        };

        expect(digestScheduledVibeRunPlan(base)).toBe(digest(base));
        expect(digestScheduledVibeRunPlan({ ...base, unmatchedQualities: ['louder'] })).not.toBe(digest(base));
        expect(digestScheduledVibeRunPlan({ ...base, valueChoiceTier: 'hosted', unmatchedQualities: ['louder'] })).toBe(
            digest({ ...base, valueChoiceTier: 'hosted', unmatchedQualities: ['louder'] })
        );
        expect(digestScheduledVibeRunPlan({ ...base, unmatchedQualities: ['louder', 'cleaner'] })).not.toBe(
            digestScheduledVibeRunPlan({ ...base, unmatchedQualities: ['cleaner', 'louder'] })
        );
    });
});

describe('unmatched quality notices in card and summary formatters', () => {
    it('places the notice before the closing sentence for brief readings and re-previews', () => {
        const readingsLines = describeBriefReadings([sampleReading], ['louder']);
        expect(readingsLines.at(-2)).toBe('No recipe for "louder": nothing was planned for it.');
        expect(readingsLines.at(-1)).toContain('Confirm records the brief only.');
        expect(describeBriefReadings([sampleReading])).not.toContain(
            'No recipe for "louder": nothing was planned for it.'
        );

        const rePreviewed = describeRePreviewedBriefReadings([sampleReading], ['louder', 'cleaner']);
        expect(rePreviewed.at(-2)).toBe('No recipe for "louder" and "cleaner": nothing was planned for them.');
        expect(rePreviewed.at(-1)).toBe(
            'Confirm records the brief only. Re-preview offers no reading to choose; ask again to plan one.'
        );
    });

    it('appends the notice to the final vibe-run summary when provided', () => {
        const context = makeContext();
        const withNotice = describeVibeRunSummary({ batches: [], context, unmatchedQualities: ['louder'] });
        const withoutNotice = describeVibeRunSummary({ batches: [], context });

        expect(withNotice).toContain('\nNo recipe for "louder": nothing was planned for it.');
        expect(withoutNotice).not.toContain('No recipe for');
    });
});
