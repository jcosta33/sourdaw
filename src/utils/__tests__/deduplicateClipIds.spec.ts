import { describe, expect, it } from 'vitest';

import { deduplicateClipIds, findDuplicateHeldClipResolutions } from '../deduplicateClipIds';

type TestClip = { id: string; tag?: string };
type TestAlternative = { id: string; clips: TestClip[] };
type TestTrack = {
    id: string;
    activeAlternativeId?: string;
    clips: TestClip[];
    alternatives?: TestAlternative[];
};

describe('deduplicateClipIds', () => {
    it('returns the input array by exact reference when all held clip ids are unique', () => {
        const tracks: TestTrack[] = [
            {
                id: 'drums',
                activeAlternativeId: 'alt-drums-1',
                clips: [{ id: 'clip-1' }],
                alternatives: [
                    { id: 'alt-drums-1', clips: [{ id: 'clip-1', tag: 'stale-active-snapshot' }] },
                    { id: 'alt-drums-2', clips: [{ id: 'clip-2' }] },
                ],
            },
            {
                id: 'perc',
                activeAlternativeId: 'alt-perc-1',
                clips: [{ id: 'clip-3' }],
                alternatives: [{ id: 'alt-perc-1', clips: [] }],
            },
        ];

        expect(deduplicateClipIds(tracks)).toBe(tracks);
        expect(findDuplicateHeldClipResolutions(tracks)).toBeNull();
    });

    it('picks the lexicographically smallest trackId independent of track array order', () => {
        const perc: TestTrack = { id: 'perc', clips: [{ id: 'clip-1', tag: 'from-perc' }] };
        const loops: TestTrack = { id: 'loops', clips: [{ id: 'clip-1', tag: 'from-loops' }] };
        const drums: TestTrack = { id: 'drums', clips: [{ id: 'clip-drums' }] };

        const percFirst = deduplicateClipIds([drums, perc, loops]);
        const loopsFirst = deduplicateClipIds([drums, loops, perc]);

        expect(percFirst.find((track) => track.id === 'loops')?.clips).toEqual([{ id: 'clip-1', tag: 'from-loops' }]);
        expect(percFirst.find((track) => track.id === 'perc')?.clips).toEqual([]);
        expect(percFirst.find((track) => track.id === 'drums')).toBe(drums);
        expect(percFirst.find((track) => track.id === 'loops')).toBe(loops);

        expect(loopsFirst.find((track) => track.id === 'loops')?.clips).toEqual([{ id: 'clip-1', tag: 'from-loops' }]);
        expect(loopsFirst.find((track) => track.id === 'perc')?.clips).toEqual([]);
        expect(loopsFirst.find((track) => track.id === 'drums')).toBe(drums);
        expect(loopsFirst.find((track) => track.id === 'loops')).toBe(loops);
    });

    it('prefers live track.clips over inactive alternative.clips even when the inactive track id sorts earlier', () => {
        const alpha: TestTrack = {
            id: 'alpha',
            activeAlternativeId: 'alt-a-active',
            clips: [],
            alternatives: [
                { id: 'alt-a-active', clips: [] },
                { id: 'alt-a-inactive', clips: [{ id: 'clip-1', tag: 'inactive' }] },
            ],
        };
        const zeta: TestTrack = {
            id: 'zeta',
            activeAlternativeId: 'alt-z-active',
            clips: [{ id: 'clip-1', tag: 'live' }],
            alternatives: [{ id: 'alt-z-active', clips: [] }],
        };

        const result = deduplicateClipIds([alpha, zeta]);

        expect(result.find((track) => track.id === 'zeta')?.clips).toEqual([{ id: 'clip-1', tag: 'live' }]);
        expect(result.find((track) => track.id === 'zeta')).toBe(zeta);
        expect(result.find((track) => track.id === 'alpha')?.alternatives?.[1]?.clips).toEqual([]);
        expect(result.find((track) => track.id === 'alpha')?.alternatives?.[0]).toBe(alpha.alternatives?.[0]);
    });

    it('leaves active alternative stale snapshots untouched so they never compete with live clips', () => {
        const drums: TestTrack = {
            id: 'drums',
            activeAlternativeId: 'alt-drums-1',
            clips: [],
            alternatives: [{ id: 'alt-drums-1', clips: [{ id: 'clip-1', tag: 'stale-active' }] }],
        };
        const zebra: TestTrack = {
            id: 'zebra',
            activeAlternativeId: 'alt-zebra-1',
            clips: [{ id: 'clip-1', tag: 'moved-live' }],
            alternatives: [{ id: 'alt-zebra-1', clips: [] }],
        };

        const tracks = [drums, zebra];

        expect(deduplicateClipIds(tracks)).toBe(tracks);
        expect(drums.alternatives?.[0]?.clips).toEqual([{ id: 'clip-1', tag: 'stale-active' }]);
        expect(zebra.clips).toEqual([{ id: 'clip-1', tag: 'moved-live' }]);
    });

    it('keeps the earliest index within one clip list and smallest alternative id across inactive alternatives', () => {
        const tracks: TestTrack[] = [
            {
                id: 'track-a',
                activeAlternativeId: 'alt-active',
                clips: [
                    { id: 'dup-same', tag: 'first' },
                    { id: 'dup-same', tag: 'second' },
                    { id: 'dup-same', tag: 'third' },
                ],
                alternatives: [
                    { id: 'alt-active', clips: [] },
                    { id: 'alt-z', clips: [{ id: 'dup-alt', tag: 'from-z' }] },
                    { id: 'alt-b', clips: [{ id: 'dup-alt', tag: 'from-b' }] },
                ],
            },
        ];

        const resolutions = findDuplicateHeldClipResolutions(tracks);
        expect(resolutions).not.toBeNull();
        expect(
            resolutions?.removals.filter((removal) => removal.alternativeIndex === -1).map((r) => r.clipIndex)
        ).toEqual([2, 1]);
        expect(resolutions?.winnerTrackIdByClipId.get('dup-same')).toBe('track-a');
        expect(resolutions?.winnerTrackIdByClipId.get('dup-alt')).toBe('track-a');

        const result = deduplicateClipIds(tracks);
        expect(result[0]?.clips).toEqual([{ id: 'dup-same', tag: 'first' }]);
        expect(result[0]?.alternatives?.[1]?.clips).toEqual([]);
        expect(result[0]?.alternatives?.[2]?.clips).toEqual([{ id: 'dup-alt', tag: 'from-b' }]);
    });

    it('ignores non-string or empty clip ids and never throws on hostile inputs', () => {
        expect(findDuplicateHeldClipResolutions(null)).toBeNull();
        expect(findDuplicateHeldClipResolutions('not-an-array')).toBeNull();
        expect(
            findDuplicateHeldClipResolutions([
                null,
                42,
                { id: 'track-a', clips: [{ id: '' }, { id: '' }, { id: 123 }, { id: 123 }, null] },
                { id: 'track-b', clips: 'bad', alternatives: [null, { id: 'alt-x', clips: [{ id: '' }] }] },
            ])
        ).toBeNull();
    });

    it('skips tracks with empty id and does not treat empty activeAlternativeId as matching empty alternative id', () => {
        const emptyIdTrack: TestTrack = { id: '', clips: [{ id: 'clip-1', tag: 'empty-track' }] };
        const drums: TestTrack = {
            id: 'drums',
            activeAlternativeId: '',
            clips: [],
            alternatives: [{ id: '', clips: [{ id: 'clip-1', tag: 'empty-alt' }] }],
        };
        const zebra: TestTrack = {
            id: 'zebra',
            activeAlternativeId: 'alt-zebra',
            clips: [{ id: 'clip-1', tag: 'live-zebra' }],
            alternatives: [{ id: 'alt-zebra', clips: [] }],
        };

        const result = deduplicateClipIds([emptyIdTrack, drums, zebra]);

        expect(result.find((track) => track.id === '')?.clips).toEqual([{ id: 'clip-1', tag: 'empty-track' }]);
        expect(result.find((track) => track.id === 'zebra')?.clips).toEqual([{ id: 'clip-1', tag: 'live-zebra' }]);
        expect(result.find((track) => track.id === 'drums')?.alternatives?.[0]?.clips).toEqual([]);
    });

    it('filters alternatives via isEligibleAlternative predicate', () => {
        const tracks: TestTrack[] = [
            {
                id: 'alpha',
                activeAlternativeId: 'alt-alpha-active',
                clips: [],
                alternatives: [
                    { id: 'alt-alpha-active', clips: [] },
                    { id: '', clips: [{ id: 'clip-1', tag: 'ineligible-alt' }] },
                ],
            },
            {
                id: 'zeta',
                activeAlternativeId: 'alt-zeta-active',
                clips: [],
                alternatives: [
                    { id: 'alt-zeta-active', clips: [] },
                    { id: 'alt-zeta-inactive', clips: [{ id: 'clip-1', tag: 'valid-alt' }] },
                ],
            },
        ];

        const resolutions = findDuplicateHeldClipResolutions(tracks, {
            isEligibleAlternative: (alternative) =>
                typeof alternative === 'object' &&
                alternative !== null &&
                typeof Reflect.get(alternative, 'id') === 'string' &&
                (Reflect.get(alternative, 'id') as string).length > 0,
        });

        expect(resolutions).toBeNull();
    });

    it('returns descending clipIndex order per list plus winner track map', () => {
        const tracks: TestTrack[] = [
            { id: 'perc', clips: [{ id: 'clip-a' }, { id: 'clip-b' }, { id: 'clip-a' }] },
            { id: 'loops', clips: [{ id: 'clip-a' }] },
        ];

        const resolutions = findDuplicateHeldClipResolutions(tracks);
        expect(resolutions).not.toBeNull();
        expect(resolutions?.winnerTrackIdByClipId.get('clip-a')).toBe('loops');
        expect(resolutions?.removals).toEqual([
            {
                trackIndex: 0,
                alternativeIndex: -1,
                clipIndex: 2,
                clipId: 'clip-a',
                trackId: 'perc',
                alternativeId: '',
            },
            {
                trackIndex: 0,
                alternativeIndex: -1,
                clipIndex: 0,
                clipId: 'clip-a',
                trackId: 'perc',
                alternativeId: '',
            },
        ]);
    });
});
