import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultTrackState } from '#/modules/Arrangement/stores';
import { addClip, createTrack, getArrangementHandlers, setTrackStoreState } from '#/modules/Arrangement/useCases';

import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { type SessionActionEntry } from '../../stores/undoSessionMirror';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';

function makeEntry(): SessionActionEntry {
    return {
        action: { type: 'setClipFollowAction', payload: { clipId: 'clip-1', followAction: 'stop' } },
        inverseAction: {
            type: 'setClipFollowAction',
            payload: { clipId: 'clip-1', followAction: null, expectedFollowAction: 'stop' },
        },
        redoAction: {
            type: 'setClipFollowAction',
            payload: { clipId: 'clip-1', followAction: 'stop', expectedFollowAction: null },
        },
    };
}

describe('setClipFollowAction session replay contract', () => {
    beforeEach(() => {
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: 'track-1', name: 'Audio', kind: 'audio', withoutDefaultDevice: true })],
        });
        addClip({
            id: 'clip-1',
            trackId: 'track-1',
            startBeat: 0,
            endBeat: 4,
            name: 'Clip 1',
            type: 'audio',
        });
    });

    afterEach(() => {
        clearHandlerRegistry();
        setTrackStoreState({ ...defaultTrackState, tracks: [] });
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
        const valid = makeEntry();

        expect(contract?.validateEntry?.(valid)).toBe(true);
        expect(
            contract?.validateEntry?.({
                ...valid,
                inverseAction: { type: 'setClipFollowAction', payload: { clipId: 'clip-1', followAction: null } },
            })
        ).toBe(false);
        expect(
            contract?.validateEntry?.({
                ...valid,
                redoAction: {
                    type: 'setClipFollowAction',
                    payload: { clipId: 'clip-1', followAction: 'play_next', expectedFollowAction: null },
                },
            })
        ).toBe(false);
        expect(
            contract?.validateEntry?.({
                ...valid,
                inverseAction: {
                    type: 'setClipFollowAction',
                    payload: { clipId: 'clip-2', followAction: null, expectedFollowAction: 'stop' },
                },
            })
        ).toBe(false);
    });
});
