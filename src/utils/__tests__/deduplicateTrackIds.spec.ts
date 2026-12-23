import { describe, expect, it } from 'vitest';

import { deduplicateTrackIds } from '../deduplicateTrackIds';

describe('deduplicateTrackIds', () => {
    it('returns the exact same array reference when all track ids are unique', () => {
        const tracks = [
            { id: 'a', name: 'A' },
            { id: 'b', name: 'B' },
        ];

        expect(deduplicateTrackIds(tracks)).toBe(tracks);
    });

    it('renames subsequent duplicate ids with -dup-2 and -dup-3 while preserving untouched row identity', () => {
        const first = { id: 'a', name: 'First' };
        const second = { id: 'a', name: 'Second' };
        const third = { id: 'a', name: 'Third' };
        const other = { id: 'b', name: 'Other' };

        const result = deduplicateTrackIds([first, other, second, third]);

        expect(result.map((track) => [track.id, track.name])).toEqual([
            ['a', 'First'],
            ['b', 'Other'],
            ['a-dup-2', 'Second'],
            ['a-dup-3', 'Third'],
        ]);
        expect(result[0]).toBe(first);
        expect(result[1]).toBe(other);
    });

    it('avoids colliding with an existing later id matching a generated suffix', () => {
        const tracks = [
            { id: 'a', name: 'First' },
            { id: 'a', name: 'Second' },
            { id: 'a-dup-2', name: 'Existing' },
        ];

        const result = deduplicateTrackIds(tracks);

        expect(result.map((track) => [track.id, track.name])).toEqual([
            ['a', 'First'],
            ['a-dup-3', 'Second'],
            ['a-dup-2', 'Existing'],
        ]);
    });

    it('re-points matching clip and alternative clip trackIds on renamed tracks only', () => {
        const otherClip = { id: 'c-other', trackId: 'other' };
        const matchingClip = { id: 'c-1', trackId: 'a' };
        const altClip = { id: 'c-alt', trackId: 'a' };
        const untouchedAlt = { id: 'alt-untouched', clips: [otherClip] };

        const first = {
            id: 'a',
            clips: [{ id: 'c-first', trackId: 'a' }],
            alternatives: [{ id: 'alt-first', clips: [{ id: 'c-first-alt', trackId: 'a' }] }],
        };
        const duplicate = {
            id: 'a',
            clips: [matchingClip, otherClip],
            alternatives: [{ id: 'alt-1', clips: [altClip] }, untouchedAlt],
        };

        const result = deduplicateTrackIds([first, duplicate]);

        expect(result[0]).toBe(first);
        expect(result[0]?.clips[0]?.trackId).toBe('a');
        expect(result[1]?.id).toBe('a-dup-2');
        expect(result[1]?.clips.map((clip) => clip.trackId)).toEqual(['a-dup-2', 'other']);
        expect(result[1]?.clips[1]).toBe(otherClip);
        expect(result[1]?.alternatives[0]?.clips[0]?.trackId).toBe('a-dup-2');
        expect(result[1]?.alternatives[1]).toBe(untouchedAlt);
    });

    it('is deterministic across repeated calls', () => {
        const input = [
            { id: 'a', name: 'A1' },
            { id: 'b', name: 'B1' },
            { id: 'a', name: 'A2' },
            { id: 'b', name: 'B2' },
        ];

        expect(deduplicateTrackIds(input)).toEqual(deduplicateTrackIds(input));
    });

    it('remints colliding alternative ids and activeAlternativeId while avoiding existing suffixes', () => {
        const firstAlt = { id: 'alt-1', clips: [{ id: 'c-first', trackId: 'a' }] };
        const first = {
            id: 'a',
            activeAlternativeId: 'alt-1',
            alternatives: [firstAlt],
        };
        const duplicate = {
            id: 'a',
            activeAlternativeId: 'alt-1',
            alternatives: [
                { id: 'alt-1', clips: [{ id: 'c-dup', trackId: 'a' }] },
                { id: 'alt-unique', clips: [] },
            ],
        };
        const existingSuffix = {
            id: 'other',
            activeAlternativeId: 'alt-1-dup-2',
            alternatives: [{ id: 'alt-1-dup-2', clips: [] }],
        };

        const result = deduplicateTrackIds([first, duplicate, existingSuffix]);

        expect(result[0]).toBe(first);
        expect(result[0]?.alternatives[0]).toBe(firstAlt);
        expect(result[1]?.id).toBe('a-dup-2');
        expect(result[1]?.activeAlternativeId).toBe('alt-1-dup-3');
        expect(result[1]?.alternatives.map((alt) => alt.id)).toEqual(['alt-1-dup-3', 'alt-unique']);
        expect(result[1]?.alternatives[0]?.clips[0]?.trackId).toBe('a-dup-2');
        expect(result[2]).toBe(existingSuffix);
    });

    it('avoids cross-kind suffix collisions between track ids and alternative ids', () => {
        const tracks = [
            {
                id: 'a',
                activeAlternativeId: 'a-dup-2',
                alternatives: [{ id: 'a-dup-2', clips: [] }],
            },
            {
                id: 'a',
                activeAlternativeId: 'alt-1',
                alternatives: [{ id: 'alt-1', clips: [] }],
            },
            {
                id: 'alt-1-dup-2',
                activeAlternativeId: 'alt-1',
                alternatives: [{ id: 'alt-1', clips: [] }],
            },
        ];

        const result = deduplicateTrackIds(tracks);
        const trackIds = result.map((track) => track.id);
        const altIds = result.flatMap((track) => track.alternatives.map((alt) => alt.id));

        expect(trackIds).toEqual(['a', 'a-dup-3', 'alt-1-dup-2']);
        expect(altIds).toEqual(['a-dup-2', 'alt-1', 'alt-1-dup-3']);
        expect(new Set([...trackIds, ...altIds]).size).toBe(6);
        expect(result[2]?.activeAlternativeId).toBe('alt-1-dup-3');
    });
});
