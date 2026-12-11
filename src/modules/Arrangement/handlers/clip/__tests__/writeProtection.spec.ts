import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { trackStore } from '../../../stores/trackStore';
import { admitWriteTargets, findWriteProtectionRefusal } from '../writeProtection';

function seedProject(): void {
    trackStore.set({
        tracks: [
            TrackDummy.create({
                id: 'open',
                clips: [
                    ClipDummy.create({ id: 'free', trackId: 'open', startBeat: 0, endBeat: 4 }),
                    ClipDummy.create({ id: 'held', trackId: 'open', startBeat: 4, endBeat: 8, locked: true }),
                ],
            }),
            TrackDummy.create({
                id: 'frozen',
                frozen: true,
                clips: [ClipDummy.create({ id: 'baked', trackId: 'frozen', startBeat: 0, endBeat: 4 })],
            }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
}

describe('findWriteProtectionRefusal', () => {
    beforeEach(seedProject);

    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('admits targets nothing protects, and targets the project does not hold', () => {
        expect(findWriteProtectionRefusal({ clipIds: ['free', 'missing'], trackIds: ['open', 'missing'] })).toBeNull();
        expect(findWriteProtectionRefusal({})).toBeNull();
    });

    it('names the first locked clip among several declared clips', () => {
        expect(findWriteProtectionRefusal({ clipIds: ['free', 'held', 'baked'] })).toBe('Clip "held" is locked');
    });

    it('names the frozen track holding a declared clip', () => {
        expect(findWriteProtectionRefusal({ clipIds: ['baked'] })).toBe('Track "frozen" is frozen');
    });

    it('names a declared frozen track', () => {
        expect(findWriteProtectionRefusal({ trackIds: ['open', 'frozen'] })).toBe('Track "frozen" is frozen');
    });

    it('refuses a time edit that would move a clip ending after its beat, and admits one past every clip', () => {
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 6 })).toContain('Clip "held" is locked');
        expect(findWriteProtectionRefusal({ movesClipsEndingAfterBeat: 8 })).toBeNull();
    });

    it('reads the targets a handler declares from the action payload', () => {
        const admit = admitWriteTargets((action: { payload: { clipIds: string[] } }) => ({
            clipIds: action.payload.clipIds,
        }));

        expect(admit({ payload: { clipIds: ['free'] } })).toBeNull();
        expect(admit({ payload: { clipIds: ['free', 'held'] } })).toBe('Clip "held" is locked');
    });
});
