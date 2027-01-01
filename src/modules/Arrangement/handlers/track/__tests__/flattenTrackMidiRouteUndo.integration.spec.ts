import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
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
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function getTrack(trackId: string) {
    return trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
}

async function run(action: AppAction) {
    return executeAppAction(action, { source: 'manual' });
}

describe('flattenTrack MIDI route undo integration', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('flatten track midi route undo integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        takeLaneStore.set(null);
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set(null);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('clears the routes flatten invalidates and restores them through undo and redo', async () => {
        const sourceClip = ClipDummy.create({
            id: 'clip-1',
            trackId: 'track-1',
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
        });
        const freezeState = {
            status: 'frozen' as const,
            freezeId: 'freeze-1',
            frozenBufferId: 'buffer-1',
        };
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    name: 'Synth',
                    kind: 'midi',
                    clips: [sourceClip],
                    frozen: true,
                    frozenBufferId: 'buffer-1',
                    freezeState,
                    midiOutputTrackId: 'track-3',
                }),
                TrackDummy.create({
                    id: 'track-2',
                    name: 'Source',
                    kind: 'midi',
                    midiOutputTrackId: 'track-1',
                }),
                TrackDummy.create({ id: 'track-3', name: 'Destination', kind: 'midi' }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        await run({ type: 'flattenTrack', payload: { trackId: 'track-1' } });

        expect(getTrack('track-1')).toMatchObject({ kind: 'audio', midiOutputTrackId: null });
        expect(getTrack('track-2')?.midiOutputTrackId).toBeNull();
        expect(getTrack('track-1')?.clips).toHaveLength(1);

        await undo();

        expect(getTrack('track-1')).toMatchObject({
            kind: 'midi',
            midiOutputTrackId: 'track-3',
            frozen: true,
            frozenBufferId: 'buffer-1',
        });
        expect(getTrack('track-2')?.midiOutputTrackId).toBe('track-1');
        expect(getTrack('track-1')?.clips).toEqual([sourceClip]);

        await redo();

        expect(getTrack('track-1')).toMatchObject({ kind: 'audio', midiOutputTrackId: null });
        expect(getTrack('track-2')?.midiOutputTrackId).toBeNull();
        expect(getTrack('track-1')?.clips).toHaveLength(1);
    });
});
