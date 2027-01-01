import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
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
import {
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import {
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Device } from '../../../models/Track';
import { markerStore } from '../../../stores/markerStore';
import { trackStore } from '../../../stores/trackStore';
import { deleteTimeRange } from '../../../useCases/clipEditing/deleteTimeRange';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';

const notifyUserMock = vi.hoisted(() => vi.fn());
// A refused undo reports through the notification seam, which needs the UI event bus.
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const OPENED_CHUNK = 'b3BlbmVk';
const SAVED_CHUNK = 'c2F2ZWQ=';
const RESAVED_CHUNK = 'cmVzYXZlZA==';

function hostedDevice(id: string): Device {
    return {
        id,
        name: 'Reverb',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'plugin-abc',
        externalInstanceId: `${id}-instance`,
        externalStateChunk: OPENED_CHUNK,
    };
}

function seedProject(): void {
    trackStore.set({
        tracks: [
            TrackDummy.create({ id: 'master', name: 'Master', kind: 'master' }),
            TrackDummy.create({
                id: 'track-1',
                name: 'Keys',
                kind: 'midi',
                clips: [
                    ClipDummy.create({
                        id: 'clip-1',
                        trackId: 'track-1',
                        type: 'midi',
                        startBeat: 0,
                        endBeat: 32,
                        audioBufferId: undefined,
                    }),
                ],
                devices: [hostedDevice('device-plugin'), hostedDevice('device-second')],
            }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
}

function keysTrack() {
    return trackStore.value!.tracks.find((track) => track.id === 'track-1')!;
}

function pluginDevice(): Device {
    return keysTrack().devices.find((device) => device.id === 'device-plugin')!;
}

function clipSpans(): [number, number][] {
    return keysTrack()
        .clips.map((clip): [number, number] => [clip.startBeat, clip.endBeat])
        .toSorted((left, right) => left[0] - right[0]);
}

/** The save path's write: a non-undoable capture of the plugin's live state. */
async function savePluginState(stateChunk: string): Promise<void> {
    const device = pluginDevice();
    await executeAppAction(
        {
            type: 'setExternalPluginState',
            payload: {
                intent: 'capture',
                deviceId: device.id,
                stateChunk,
                expectedInstanceId: device.externalInstanceId!,
                expectedStateChunk: device.externalStateChunk ?? null,
            },
        },
        { source: 'manual', skipMacroRecording: true }
    );
    flushAutomergeStorageWrites();
    expect(pluginDevice().externalStateChunk).toBe(stateChunk);
}

/** The same capture when only the portable id is missing: the chunk does not move. */
async function savePortableId(portableId: string): Promise<void> {
    const device = pluginDevice();
    await executeAppAction(
        {
            type: 'setExternalPluginState',
            payload: {
                intent: 'capture',
                deviceId: device.id,
                stateChunk: OPENED_CHUNK,
                expectedInstanceId: device.externalInstanceId!,
                expectedStateChunk: OPENED_CHUNK,
                portableId,
            },
        },
        { source: 'manual', skipMacroRecording: true }
    );
    flushAutomergeStorageWrites();
    expect(pluginDevice().externalPluginPortableId).toBe(portableId);
}

function editDevices(edit: (devices: Device[]) => Device[]): void {
    const state = trackStore.value!;
    trackStore.set({
        ...state,
        tracks: state.tracks.map((track) =>
            track.id === 'track-1' ? { ...track, devices: edit(track.devices) } : track
        ),
    });
    flushAutomergeStorageWrites();
}

function runAction(action: AppAction): () => Promise<void> {
    return async () => {
        await executeAppAction(action, { source: 'manual' });
    };
}

const timeEdits: ReadonlyArray<{ name: string; run: () => Promise<void> }> = [
    { name: 'insert time', run: runAction({ type: 'insertTime', payload: { atBeat: 8, durationBeats: 4 } }) },
    { name: 'delete time', run: runAction({ type: 'deleteTime', payload: { startBeat: 8, endBeat: 16 } }) },
    {
        name: 'duplicate time',
        run: runAction({ type: 'duplicateTimeRange', payload: { startBeat: 8, endBeat: 16 } }),
    },
    {
        name: 'selected-range deletion',
        run: async () => {
            await deleteTimeRange(8, 16, ['track-1']);
        },
    },
];

describe('undo of a time edit after a save captured plugin state', () => {
    beforeEach(() => {
        Container.clear();
        notifyUserMock.mockReset();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('time edit plugin state save');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        setTimeOperationDependencies({
            savedRestorePlanValidators: {
                automation: isValidAutomationTimeStateRestorePlan,
                midi: isValidMidiTimeStateRestorePlan,
                timelineMap: isValidTimelineMapStateRestorePlan,
            },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
        clearUndoHistory();
        resetActionReplayAuthority();
        fillActionDispatchRegisteredPorts();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        seedProject();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        markerStore.set({ markers: [], sections: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it.each(timeEdits)('undoes and redoes $name, keeping the newest saved plugin state', async ({ run }) => {
        const before = clipSpans();
        await run();
        flushAutomergeStorageWrites();
        const after = clipSpans();
        expect(after).not.toEqual(before);
        await savePluginState(SAVED_CHUNK);

        await undo();

        expect(clipSpans()).toEqual(before);
        expect(pluginDevice().externalStateChunk).toBe(SAVED_CHUNK);

        await savePluginState(RESAVED_CHUNK);
        await redo();

        expect(clipSpans()).toEqual(after);
        expect(pluginDevice().externalStateChunk).toBe(RESAVED_CHUNK);

        await undo();

        expect(clipSpans()).toEqual(before);
        expect(pluginDevice().externalStateChunk).toBe(RESAVED_CHUNK);
    });

    it.each(timeEdits)('undoes and redoes $name after a save added only the portable id', async ({ run }) => {
        const before = clipSpans();
        await run();
        flushAutomergeStorageWrites();
        const after = clipSpans();
        await savePortableId('clap:com.vendor.reverb');

        await undo();

        expect(clipSpans()).toEqual(before);
        expect(pluginDevice().externalPluginPortableId).toBe('clap:com.vendor.reverb');

        await redo();

        expect(clipSpans()).toEqual(after);
        expect(pluginDevice().externalPluginPortableId).toBe('clap:com.vendor.reverb');
    });

    describe.each(timeEdits)('after $name', ({ run }) => {
        it.each<[string, (devices: Device[]) => Device[]]>([
            [
                'a device parameter edit',
                (devices) => devices.map((device) => ({ ...device, parameterValues: { mix: 0.5 } })),
            ],
            ['a device reorder', (devices) => devices.toReversed()],
        ])('still refuses the undo after %s', async (_name, edit) => {
            await run();
            flushAutomergeStorageWrites();
            const after = clipSpans();
            await savePluginState(SAVED_CHUNK);
            editDevices(edit);
            const edited = keysTrack().devices;

            await Promise.allSettled([undo()]);

            expect(clipSpans()).toEqual(after);
            expect(keysTrack().devices).toEqual(edited);
        });
    });
});
