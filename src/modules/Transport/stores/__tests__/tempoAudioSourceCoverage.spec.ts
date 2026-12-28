import { describe, expect, it } from 'vitest';

import { type TempoAudioSourcePromotionSnapshot } from '../../events/tempoAudioSourceSnapshots';
import { getTempoAudioSourceRequirements, tempoAudioSourceCoverageMatches } from '../tempoAudioSourceCoverage';

describe('tempoAudioSourceCoverage', () => {
    it('requires and matches base gap capture for a partial-span selected take when activeCompRegions is empty', () => {
        const document = {
            tracks: {
                tracks: [
                    {
                        id: 'audio',
                        activeAlternativeId: 'main',
                        clips: [
                            {
                                id: 'source',
                                trackId: 'audio',
                                type: 'audio',
                                startBeat: 0,
                                endBeat: 12,
                                audioBufferId: 'bursts',
                                audioOffsetBeats: 8,
                            },
                        ],
                        alternatives: [],
                    },
                ],
            },
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'audio',
                        activeCompRegions: [],
                        takes: [
                            {
                                id: 'selected',
                                clipId: 'source',
                                name: 'Selected',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                                sourceOffsetBeats: 4,
                            },
                        ],
                    },
                ],
            },
        };

        const requirements = getTempoAudioSourceRequirements(document);
        expect(requirements).not.toBeNull();
        expect(requirements?.regions).toEqual([]);
        expect(requirements?.gaps).toEqual([
            expect.objectContaining({
                trackId: 'audio',
                laneId: 'lane',
                clipId: 'source',
                startBeat: 4,
                endBeat: 12,
            }),
        ]);

        const snapshot = {
            startBeat: 4,
            audioOffsetSeconds: 6,
            audioLoopStartSeconds: 6,
            audioLoopPassEntrySeconds: 6,
            audioLoopPassOriginBeat: 4,
            loopOriginBeat: 4,
            loopLength: 8,
        };
        const promotionWithGap: TempoAudioSourcePromotionSnapshot = {
            version: 1,
            clips: [
                {
                    trackId: 'audio',
                    collection: 'active',
                    alternativeId: 'main',
                    clipId: 'source',
                    inputs: {
                        startBeat: 0,
                        endBeat: 12,
                        audioBufferId: 'bursts',
                        audioOffsetBeats: 8,
                    },
                    before: {},
                    after: {
                        audioOffsetSeconds: 4,
                        audioUnwrappedOffsetSeconds: 4,
                    },
                },
            ],
            takes: [
                {
                    trackId: 'audio',
                    laneId: 'lane',
                    takeId: 'selected',
                    clipId: 'source',
                    inputs: { startBeat: 0, endBeat: 4, sourceOffsetBeats: 4 },
                    before: {},
                    after: { sourceOffsetSeconds: 2 },
                },
            ],
            regions: [],
            gaps: [
                {
                    trackId: 'audio',
                    laneId: 'lane',
                    clipId: 'source',
                    startBeat: 4,
                    endBeat: 12,
                    before: { present: false },
                    after: { present: true, value: snapshot },
                },
            ],
            gapFieldPresence: [{ trackId: 'audio', laneId: 'lane', before: false, after: true }],
        };

        expect(tempoAudioSourceCoverageMatches(document, promotionWithGap)).toBe(true);
        expect(
            tempoAudioSourceCoverageMatches(document, {
                ...promotionWithGap,
                gaps: [],
                gapFieldPresence: [],
            })
        ).toBe(false);
    });

    it('requires no gap captures when activeCompRegions is empty and all takes are unselected', () => {
        const document = {
            tracks: {
                tracks: [
                    {
                        id: 'audio',
                        activeAlternativeId: 'main',
                        clips: [
                            {
                                id: 'source',
                                trackId: 'audio',
                                type: 'audio',
                                startBeat: 0,
                                endBeat: 12,
                                audioBufferId: 'bursts',
                                audioOffsetBeats: 8,
                            },
                        ],
                        alternatives: [],
                    },
                ],
            },
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'audio',
                        activeCompRegions: [],
                        takes: [
                            {
                                id: 'unselected',
                                clipId: 'source',
                                name: 'Unselected',
                                startBeat: 0,
                                endBeat: 4,
                                selected: false,
                                sourceOffsetBeats: 4,
                            },
                        ],
                    },
                ],
            },
        };

        const requirements = getTempoAudioSourceRequirements(document);
        expect(requirements).not.toBeNull();
        expect(requirements?.gaps).toEqual([]);
    });

    it('prefers full-span activeCompRegions over a partial selected take and requires no gap captures', () => {
        const document = {
            tracks: {
                tracks: [
                    {
                        id: 'audio',
                        activeAlternativeId: 'main',
                        clips: [
                            {
                                id: 'source',
                                trackId: 'audio',
                                type: 'audio',
                                startBeat: 0,
                                endBeat: 12,
                                audioBufferId: 'bursts',
                                audioOffsetBeats: 8,
                            },
                        ],
                        alternatives: [],
                    },
                ],
            },
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'audio',
                        activeCompRegions: [{ startBeat: 0, endBeat: 12, takeId: 'full' }],
                        takes: [
                            {
                                id: 'partial-selected',
                                clipId: 'source',
                                name: 'Partial Selected',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                                sourceOffsetBeats: 4,
                            },
                            {
                                id: 'full',
                                clipId: 'source',
                                name: 'Full',
                                startBeat: 0,
                                endBeat: 12,
                                selected: false,
                            },
                        ],
                    },
                ],
            },
        };

        const requirements = getTempoAudioSourceRequirements(document);
        expect(requirements).not.toBeNull();
        expect(requirements?.gaps).toEqual([]);
    });

    it('derives no gaps from a selected take whose source clip is absent', () => {
        const document = {
            tracks: {
                tracks: [
                    {
                        id: 'audio',
                        activeAlternativeId: 'main',
                        clips: [
                            {
                                id: 'active',
                                trackId: 'audio',
                                type: 'audio',
                                startBeat: 0,
                                endBeat: 12,
                                audioBufferId: 'bursts',
                                audioOffsetBeats: 8,
                            },
                        ],
                        alternatives: [],
                    },
                ],
            },
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'audio',
                        activeCompRegions: [],
                        takes: [
                            {
                                id: 'orphan',
                                clipId: 'inactive',
                                name: 'Inactive alternative',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                                sourceOffsetBeats: 4,
                            },
                        ],
                    },
                ],
            },
        };

        const requirements = getTempoAudioSourceRequirements(document);

        expect(requirements).not.toBeNull();
        expect(requirements?.gaps).toEqual([]);
    });

    it('applies a selected take only to owners in its own alternative collection', () => {
        const document = {
            tracks: {
                tracks: [
                    {
                        id: 'audio',
                        activeAlternativeId: 'main',
                        clips: [
                            {
                                id: 'active',
                                trackId: 'audio',
                                type: 'audio',
                                startBeat: 0,
                                endBeat: 12,
                                audioBufferId: 'bursts',
                                audioOffsetBeats: 8,
                            },
                        ],
                        alternatives: [
                            {
                                id: 'alt',
                                name: 'Inactive',
                                clips: [
                                    {
                                        id: 'inactive',
                                        trackId: 'audio',
                                        type: 'audio',
                                        startBeat: 0,
                                        endBeat: 4,
                                        audioBufferId: 'bursts',
                                        audioOffsetBeats: 8,
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'audio',
                        activeCompRegions: [],
                        takes: [
                            {
                                id: 'inactive-selected',
                                clipId: 'inactive',
                                name: 'Inactive selection',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                            },
                        ],
                    },
                ],
            },
        };

        const requirements = getTempoAudioSourceRequirements(document);

        expect(requirements).not.toBeNull();
        expect(requirements?.gaps).toEqual([]);
    });

    it('requires no base capture from a selected take that no longer overlaps its moved clip', () => {
        const document = {
            tracks: {
                tracks: [
                    {
                        id: 'audio',
                        activeAlternativeId: 'main',
                        clips: [
                            {
                                id: 'moved',
                                trackId: 'audio',
                                type: 'audio',
                                startBeat: 9,
                                endBeat: 17,
                                audioBufferId: 'bursts',
                            },
                            {
                                id: 'unrelated',
                                trackId: 'audio',
                                type: 'audio',
                                startBeat: 0,
                                endBeat: 8,
                                audioBufferId: 'bursts',
                            },
                        ],
                        alternatives: [],
                    },
                ],
            },
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'audio',
                        activeCompRegions: [],
                        takes: [
                            {
                                id: 'moved-selected',
                                clipId: 'moved',
                                name: 'Moved selection',
                                startBeat: 0,
                                endBeat: 8,
                                selected: true,
                            },
                        ],
                    },
                ],
            },
        };

        const requirements = getTempoAudioSourceRequirements(document);

        expect(requirements).not.toBeNull();
        expect(requirements?.gaps).toEqual([]);
    });

    it('clamps an implicit selected take to its partially moved clip and requires base capture for the vacated unrelated clip', () => {
        const document = {
            tracks: {
                tracks: [
                    {
                        id: 'audio',
                        activeAlternativeId: 'main',
                        clips: [
                            {
                                id: 'moved',
                                trackId: 'audio',
                                type: 'audio',
                                startBeat: 4,
                                endBeat: 12,
                                audioBufferId: 'moved-bursts',
                            },
                            {
                                id: 'unrelated',
                                trackId: 'audio',
                                type: 'audio',
                                startBeat: 0,
                                endBeat: 4,
                                audioBufferId: 'unrelated-bursts',
                            },
                        ],
                        alternatives: [],
                    },
                ],
            },
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'audio',
                        activeCompRegions: [],
                        takes: [
                            {
                                id: 'moved-selected',
                                clipId: 'moved',
                                name: 'Moved selection',
                                startBeat: 0,
                                endBeat: 8,
                                selected: true,
                            },
                        ],
                    },
                ],
            },
        };

        const requirements = getTempoAudioSourceRequirements(document);

        expect(requirements).not.toBeNull();
        expect(
            requirements?.gaps
                .map(({ clipId, startBeat, endBeat }) => ({ clipId, startBeat, endBeat }))
                .sort((left, right) => left.startBeat - right.startBeat)
        ).toEqual([
            { clipId: 'unrelated', startBeat: 0, endBeat: 4 },
            { clipId: 'moved', startBeat: 8, endBeat: 12 },
        ]);
    });
});
