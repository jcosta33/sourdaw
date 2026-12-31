import { describe, expect, it } from 'vitest';

import { describeTrackRemoval } from '../describeTrackRemoval';

type Ids = { id: string }[];

function makeTrack(clips: Ids, devices: Ids, inactiveClips: Ids = []): Parameters<typeof describeTrackRemoval>[0] {
    return {
        name: 'Rolling Bass',
        clips,
        devices,
        activeAlternativeId: 'main',
        alternatives: [
            // The active alternative's stored copy is stale: it must not be counted.
            { id: 'main', clips: [{ id: 'clip-long-gone' }] },
            { id: 'other', clips: inactiveClips },
        ],
    };
}

function detailFor(track: Parameters<typeof describeTrackRemoval>[0]): string | undefined {
    return describeTrackRemoval(track).fate?.removes.detail;
}

describe('describeTrackRemoval', () => {
    it('asks by name, says what goes and how long undo can bring it all back', () => {
        const track = makeTrack([{ id: 'clip-1' }, { id: 'clip-2' }], [{ id: 'device-1' }, { id: 'device-2' }]);

        expect(describeTrackRemoval(track)).toEqual({
            title: 'Delete “Rolling Bass”?',
            fate: {
                removes: { what: 'The track', detail: 'and what is on it: 2 clips and 2 devices' },
                undo: 'Brings it all back, until you leave this arrangement, branch or project',
            },
            confirmLabel: 'Delete track',
            variant: 'danger',
        });
    });

    it('counts every clip the delete takes once, those of an inactive alternative included', () => {
        const track = makeTrack([{ id: 'clip-1' }], [], [{ id: 'clip-1' }, { id: 'clip-2' }]);

        expect(detailFor(track)).toBe('and what is on it: 2 clips');
    });

    it('speaks of one of a kind in the singular', () => {
        expect(detailFor(makeTrack([{ id: 'clip-1' }], [{ id: 'device-1' }]))).toBe(
            'and what is on it: 1 clip and 1 device'
        );
    });

    it('says nothing about a kind the track has none of', () => {
        expect(detailFor(makeTrack([], [{ id: 'device-1' }]))).toBe('and what is on it: 1 device');
        expect(detailFor(makeTrack([{ id: 'clip-1' }], []))).toBe('and what is on it: 1 clip');
    });

    it('says nothing about what is on an empty track', () => {
        expect(detailFor(makeTrack([], []))).toBeUndefined();
    });
});
