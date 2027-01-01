import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ClipDummy } from '#/modules/Arrangement/__tests__/ClipDummy';
import { TrackDummy } from '#/modules/Arrangement/__tests__/TrackDummy';
import { trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';

import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';

function makeEntry() {
    return {
        id: 'e1',
        label: 'Set clip follow action',
        timestamp: 1,
        action: { type: 'setClipFollowAction' as const, payload: { clipId: 'clip-1', followAction: 'stop' as const } },
        inverseAction: {
            type: 'setClipFollowAction' as const,
            payload: { clipId: 'clip-1', followAction: null, expectedFollowAction: 'stop' as const },
        },
        redoAction: {
            type: 'setClipFollowAction' as const,
            payload: { clipId: 'clip-1', followAction: 'stop' as const, expectedFollowAction: null },
        },
    };
}

describe('setClipFollowAction session replay contract', () => {
    beforeEach(() => {
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        const clip = ClipDummy.create({ id: 'clip-1', trackId: 'track-1' });
        const track = TrackDummy.create({ id: 'track-1', clips: [clip] });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    });

    afterEach(() => {
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('is registered as a version-1 forward reversible contract', () => {
        const contract = getInternalUndoSessionReplayContracts().find(
            (candidate) => candidate.actionType === 'setClipFollowAction'
        );
        expect(contract).toMatchObject({ role: 'forward', operationVersion: 1 });
    });

    it('validates argument shapes including null and expectedFollowAction while rejecting invalid values', () => {
        const contract = getInternalUndoSessionReplayContracts().find(
            (candidate) => candidate.actionType === 'setClipFollowAction'
        );

        expect(contract?.validateArguments({ clipId: 'clip-1', followAction: 'stop' })).toBe(true);
        expect(contract?.validateArguments({ clipId: 'clip-1', followAction: null })).toBe(true);
        expect(
            contract?.validateArguments({ clipId: 'clip-1', followAction: null, expectedFollowAction: 'stop' })
        ).toBe(true);
        expect(contract?.validateArguments({ clipId: 'clip-1', followAction: 'explode' })).toBe(false);
        expect(contract?.validateArguments({ clipId: 'clip-1', followAction: 'stop', extra: true })).toBe(false);
        expect(contract?.validateArguments({ clipId: 'clip-1' })).toBe(false);
    });

    it('validates genuine guarded entries and rejects missing guards or mismatched legs', () => {
        const contract = getInternalUndoSessionReplayContracts().find(
            (candidate) => candidate.actionType === 'setClipFollowAction'
        );
        const validateEntryRaw = contract?.validateEntry as (entry: unknown) => boolean;
        const valid = makeEntry();

        expect(validateEntryRaw(valid)).toBe(true);
        expect(
            validateEntryRaw({
                ...valid,
                inverseAction: { type: 'setClipFollowAction', payload: { clipId: 'clip-1', followAction: null } },
            })
        ).toBe(false);
        expect(
            validateEntryRaw({
                ...valid,
                redoAction: {
                    type: 'setClipFollowAction',
                    payload: { clipId: 'clip-1', followAction: 'play_next', expectedFollowAction: null },
                },
            })
        ).toBe(false);
        expect(
            validateEntryRaw({
                ...valid,
                inverseAction: {
                    type: 'setClipFollowAction',
                    payload: { clipId: 'clip-2', followAction: null, expectedFollowAction: 'stop' },
                },
            })
        ).toBe(false);
    });
});
