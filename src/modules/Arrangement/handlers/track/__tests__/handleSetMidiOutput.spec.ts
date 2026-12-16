import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const notifyUserMock = vi.hoisted(() => vi.fn());
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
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

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { handleClearMidiOutput } from '../handleClearMidiOutput';
import { handleSetMidiOutput } from '../handleSetMidiOutput';
import { handleRestoreMidiOutput } from '../restoreMidiOutput';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function track(trackId: string) {
    return trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
}

describe('handleSetMidiOutput and handleClearMidiOutput', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillCommandRegisteredPorts();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('setMidiOutput handler spec');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'audio-1', name: 'Vocals', kind: 'audio' }),
                TrackDummy.create({ id: 'midi-1', name: 'Lead', kind: 'midi' }),
                TrackDummy.create({ id: 'midi-2', name: 'Synth', kind: 'midi' }),
                TrackDummy.create({ id: 'midi-3', name: 'Pad', kind: 'midi' }),
            ],
            selectedTrackId: 'midi-1',
            ghostClips: [],
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    async function run(action: Parameters<typeof executeAppAction>[0]) {
        return executeAppAction(action);
    }

    it('routes MIDI output through executeAppAction with undo and redo', async () => {
        await run({ type: 'setMidiOutput', payload: { trackId: 'midi-1', destinationTrackId: 'midi-2' } });
        expect(track('midi-1')?.midiOutputTrackId).toBe('midi-2');

        await undo();
        expect(track('midi-1')?.midiOutputTrackId).toBeNull();

        await redo();
        expect(track('midi-1')?.midiOutputTrackId).toBe('midi-2');
    });

    it('rejects missing source track, missing destination track, self-route, and non-MIDI tracks', async () => {
        const missingSource = {
            type: 'setMidiOutput',
            payload: { trackId: 'missing', destinationTrackId: 'midi-2' },
        } as const;
        expect(handleSetMidiOutput.validate?.(missingSource, { actions: [missingSource], actionIndex: 0 })).toBe(false);
        expect(
            handleSetMidiOutput.validationRefusalReason?.(missingSource, { actions: [missingSource], actionIndex: 0 })
        ).toBe('Track "missing" was not found');
        await expect(run(missingSource)).rejects.toThrow('Track "missing" was not found');

        const nonMidiSource = {
            type: 'setMidiOutput',
            payload: { trackId: 'audio-1', destinationTrackId: 'midi-2' },
        } as const;
        await expect(run(nonMidiSource)).rejects.toThrow('Track "audio-1" cannot send MIDI');

        const missingDestination = {
            type: 'setMidiOutput',
            payload: { trackId: 'midi-1', destinationTrackId: 'missing' },
        } as const;
        await expect(run(missingDestination)).rejects.toThrow('Destination track "missing" was not found');

        const nonMidiDestination = {
            type: 'setMidiOutput',
            payload: { trackId: 'midi-1', destinationTrackId: 'audio-1' },
        } as const;
        await expect(run(nonMidiDestination)).rejects.toThrow('Destination track "audio-1" cannot receive MIDI');

        const selfRoute = {
            type: 'setMidiOutput',
            payload: { trackId: 'midi-1', destinationTrackId: 'midi-1' },
        } as const;
        expect(handleSetMidiOutput.isNoop?.(selfRoute)).toBe(false);
        await expect(run(selfRoute)).rejects.toThrow('A track cannot route MIDI output to itself');
        expect(track('midi-1')?.midiOutputTrackId).toBeNull();
    });

    it('rejects direct and indirect routing cycles', async () => {
        await run({ type: 'setMidiOutput', payload: { trackId: 'midi-2', destinationTrackId: 'midi-1' } });
        await expect(
            run({ type: 'setMidiOutput', payload: { trackId: 'midi-1', destinationTrackId: 'midi-2' } })
        ).rejects.toThrow('would create a routing cycle');
        expect(track('midi-1')?.midiOutputTrackId).toBeNull();

        await run({ type: 'setMidiOutput', payload: { trackId: 'midi-3', destinationTrackId: 'midi-2' } });
        await expect(
            run({ type: 'setMidiOutput', payload: { trackId: 'midi-1', destinationTrackId: 'midi-3' } })
        ).rejects.toThrow('would create a routing cycle');
        expect(track('midi-1')?.midiOutputTrackId).toBeNull();
    });

    it('reports conflict if execute runs directly on an invalid route without setting canReportConflict', () => {
        expect(handleSetMidiOutput.canReportConflict).toBe(false);
        expect(
            handleSetMidiOutput.execute({
                type: 'setMidiOutput',
                payload: { trackId: 'midi-1', destinationTrackId: 'audio-1' },
            })
        ).toEqual({
            status: 'conflict',
            reason: 'Destination track "audio-1" cannot receive MIDI',
        });
    });

    it('refuses clearMidiOutput when track is missing or non-MIDI', async () => {
        const missingClear = { type: 'clearMidiOutput', payload: { trackId: 'missing' } } as const;
        expect(handleClearMidiOutput.isNoop?.(missingClear)).toBe(false);
        await expect(run(missingClear)).rejects.toThrow('Track "missing" was not found');

        const audioClear = { type: 'clearMidiOutput', payload: { trackId: 'audio-1' } } as const;
        await expect(run(audioClear)).rejects.toThrow('Track "audio-1" cannot send MIDI');
        expect(
            handleClearMidiOutput.execute({
                type: 'clearMidiOutput',
                payload: { trackId: 'missing' },
            })
        ).toEqual({
            status: 'conflict',
            reason: 'Track "missing" was not found',
        });
    });

    it('clears MIDI output through executeAppAction with undo and redo', async () => {
        await run({ type: 'setMidiOutput', payload: { trackId: 'midi-1', destinationTrackId: 'midi-2' } });
        expect(track('midi-1')?.midiOutputTrackId).toBe('midi-2');

        await run({ type: 'clearMidiOutput', payload: { trackId: 'midi-1' } });
        expect(track('midi-1')?.midiOutputTrackId).toBeNull();

        await undo();
        expect(track('midi-1')?.midiOutputTrackId).toBe('midi-2');

        await redo();
        expect(track('midi-1')?.midiOutputTrackId).toBeNull();
    });

    it('declares batchExecution singleton and is refused by executeAppActionBatch when batched with another action', async () => {
        expect(handleSetMidiOutput.batchExecution).toBe('singleton');
        expect(handleClearMidiOutput.batchExecution).toBe('singleton');

        const setBatchResult = await executeAppActionBatch([
            { type: 'setMidiOutput', payload: { trackId: 'midi-1', destinationTrackId: 'midi-2' } },
            { type: 'renameTrack', payload: { trackId: 'midi-2', name: 'Renamed' } },
        ]);
        expect(setBatchResult).toEqual({
            status: 'rejected',
            reason: 'Action must execute as a singleton batch: setMidiOutput',
            actions: [],
        });
        expect(track('midi-1')?.midiOutputTrackId).toBeNull();
        expect(track('midi-2')?.name).toBe('Synth');

        await run({ type: 'setMidiOutput', payload: { trackId: 'midi-1', destinationTrackId: 'midi-2' } });
        const clearBatchResult = await executeAppActionBatch([
            { type: 'clearMidiOutput', payload: { trackId: 'midi-1' } },
            { type: 'renameTrack', payload: { trackId: 'midi-2', name: 'Renamed' } },
        ]);
        expect(clearBatchResult).toEqual({
            status: 'rejected',
            reason: 'Action must execute as a singleton batch: clearMidiOutput',
            actions: [],
        });
        expect(track('midi-1')?.midiOutputTrackId).toBe('midi-2');
    });

    it('refuses dangling or cyclic replacement in handleRestoreMidiOutput without mutating trackStore', async () => {
        expect(
            handleRestoreMidiOutput.execute({
                type: 'restoreMidiOutput',
                payload: { trackId: 'midi-1', expected: null, replacement: 'deleted-track' },
            })
        ).toEqual({
            status: 'conflict',
            reason: 'Destination track "deleted-track" was not found',
        });
        expect(track('midi-1')?.midiOutputTrackId).toBeNull();

        await run({ type: 'setMidiOutput', payload: { trackId: 'midi-2', destinationTrackId: 'midi-1' } });
        expect(
            handleRestoreMidiOutput.execute({
                type: 'restoreMidiOutput',
                payload: { trackId: 'midi-1', expected: null, replacement: 'midi-2' },
            })
        ).toEqual({
            status: 'conflict',
            reason: 'Routing MIDI from "midi-1" to "midi-2" would create a routing cycle',
        });
        expect(track('midi-1')?.midiOutputTrackId).toBeNull();
    });
});
