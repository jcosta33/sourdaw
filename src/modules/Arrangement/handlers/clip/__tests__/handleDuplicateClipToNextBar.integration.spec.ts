import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppActionBatch,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

describe('handleDuplicateClipToNextBar atomic integration', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('duplicate clip to next bar atomic integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        const clip = ClipDummy.create({ id: 'clip-1', startBeat: 0, endBeat: 4 });
        const track = TrackDummy.create({ id: 'track-1', clips: [clip] });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('commits through a compensable atomic batch and undo removes the duplicate', async () => {
        const result = await executeAppActionBatch(
            [{ type: 'duplicateClipToNextBar', payload: { clipId: 'clip-1' } }],
            {
                source: 'prompt',
                requireCompensation: true,
            }
        );

        expect(result.status).toBe('committed');
        expect(trackStore.value?.tracks[0]?.clips).toHaveLength(2);
        const duplicated = trackStore.value!.tracks[0]!.clips.find((clip) => clip.id !== 'clip-1');
        expect(duplicated).toBeDefined();

        await undo();

        expect(trackStore.value?.tracks[0]?.clips).toHaveLength(1);
        expect(trackStore.value?.tracks[0]?.clips[0]?.id).toBe('clip-1');
    });

    it('stays a singleton action and refuses to join a batch that removes its owning track', async () => {
        const result = await executeAppActionBatch(
            [
                { type: 'duplicateClipToNextBar', payload: { clipId: 'clip-1' } },
                { type: 'removeTrack', payload: { trackId: 'track-1' } },
            ],
            { source: 'prompt' }
        );

        expect(result).toMatchObject({
            status: 'rejected',
            reason: expect.stringContaining('Action must execute as a singleton batch: duplicateClipToNextBar'),
        });
        expect(trackStore.value?.tracks).toHaveLength(1);
        expect(trackStore.value?.tracks[0]?.clips).toHaveLength(1);
    });
});
