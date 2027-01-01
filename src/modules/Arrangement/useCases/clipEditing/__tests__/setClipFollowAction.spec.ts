import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { trackStore } from '../../../stores/trackStore';
import { setClipFollowAction } from '../setClipFollowAction';

describe('setClipFollowAction', () => {
    beforeEach(() => {
        const clip = ClipDummy.create({
            id: 'clip-1',
            trackId: 'track-1',
            name: 'Lead',
            color: '#123456',
            gain: 0.75,
        });
        const track = TrackDummy.create({ id: 'track-1', clips: [clip] });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    });

    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('sets followAction on the clip, preserves unrelated fields, and returns true', () => {
        const before = structuredClone(trackStore.value?.tracks[0]?.clips[0]);

        expect(setClipFollowAction('clip-1', 'play_next')).toBe(true);

        const updated = trackStore.value?.tracks[0]?.clips[0];
        expect(updated).toEqual({ ...before, followAction: 'play_next' });
    });

    it('deletes the own followAction key when cleared with null and returns true', () => {
        expect(setClipFollowAction('clip-1', 'stop')).toBe(true);
        expect(trackStore.value?.tracks[0]?.clips[0]?.followAction).toBe('stop');

        expect(setClipFollowAction('clip-1', null)).toBe(true);

        const cleared = trackStore.value?.tracks[0]?.clips[0];
        if (!cleared) {
            throw new Error('Expected cleared clip');
        }
        expect(cleared.followAction).toBeUndefined();
        expect(Object.hasOwn(cleared, 'followAction')).toBe(false);
    });

    it('returns false when the clip is missing', () => {
        expect(setClipFollowAction('missing-clip', 'stop')).toBe(false);
    });
});
