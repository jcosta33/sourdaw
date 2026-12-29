import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { registerDeviceStateCopiers } from '#/app/registerDeviceStateCopiers';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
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
import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Device } from '../../../models/Track';
import { clipSelectionStore } from '../../../stores/clipSelectionStore';
import { sanitizeTrackSnapshot } from '../../../stores/trackSnapshotDecode';
import { trackStore } from '../../../stores/trackStore';
import { ArrangementEventBus, setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { hostedPluginProjectIdentity } from '../../../useCases/hostedPluginProjectIdentity';

beforeEach(() => {
    fillCommandRegisteredPorts();
    registerDeviceStateCopiers();
});

const notifyUserMock = vi.hoisted(() => vi.fn());
// A refused undo reports through the notification seam, which needs the UI event bus.
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notifyUserMock,
}));

class NoopArrangementEventBus extends ArrangementEventBus {
    async emit(): Promise<void> {}
}

// Restoring a track or device drives the live engine strip after commit, which jsdom's
// stubbed AudioContext cannot build. The subject is the plugin state project truth holds
// after each undo, so the engine seam is stubbed over the real barrel.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
    getAudioDevices: vi.fn(() => Promise.resolve([])),
    getTrackAnalyser: vi.fn(() => null),
    getMasterAnalyser: vi.fn(() => null),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
}));

// The live strip projection and device-chain delta build Web Audio nodes jsdom cannot;
// the subject is project truth.
vi.mock('../../../useCases/projectTrackToLiveStrip', () => ({
    projectTrackToLiveStrip: vi.fn(),
}));
vi.mock('../../../useCases/device/applyDeviceChainRuntimeDelta', () => ({
    applyDeviceChainRuntimeDelta: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
}));

const pluginHostMocks = vi.hoisted(() => ({
    activateExternalPlugin: vi.fn(),
    unloadPlugin: vi.fn(),
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    activateExternalPlugin: pluginHostMocks.activateExternalPlugin,
    unloadPlugin: pluginHostMocks.unloadPlugin,
    unloadPluginCarryingLiveState: pluginHostMocks.unloadPlugin,
}));

const CHUNK = 'c2F2ZWQ=';
const PORTABLE_ID = 'clap:com.vendor.reverb';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

/** A device a build without portable ids wrote. */
function olderDevice(id: string): Device {
    return {
        id,
        name: 'Reverb',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'plugin-abc',
        externalInstanceId: `${id}-instance`,
        externalStateChunk: CHUNK,
    };
}

function tracks() {
    return trackStore.value!.tracks;
}

function device(deviceId: string): Device | undefined {
    return tracks()
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
}

function clipIds(): string[] {
    return tracks().flatMap((track) => track.clips.map((clip) => clip.id));
}

/** The save path's write when only the portable id is missing: the chunk does not move. */
async function savePortableId(deviceId: string): Promise<void> {
    const current = device(deviceId)!;
    await executeAppAction(
        {
            type: 'setExternalPluginState',
            payload: {
                intent: 'capture',
                deviceId,
                stateChunk: CHUNK,
                expectedInstanceId: current.externalInstanceId!,
                expectedStateChunk: CHUNK,
                portableId: PORTABLE_ID,
            },
        },
        { source: 'manual', skipMacroRecording: true }
    );
    expect(device(deviceId)?.externalPluginPortableId).toBe(PORTABLE_ID);
}

async function run(action: AppAction): Promise<void> {
    await executeAppAction(action, { source: 'manual' });
}

describe('undo and redo keep the portable id a save added to an older hosted device', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        initInputMonitoringProjectAccess();
        pluginHostMocks.activateExternalPlugin.mockReset();
        pluginHostMocks.unloadPlugin.mockReset();
        pluginHostMocks.activateExternalPlugin.mockReturnValue(Promise.resolve({ status: 'active' }));
        pluginHostMocks.unloadPlugin.mockResolvedValue(undefined);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('portable plugin id save integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        setArrangementEventBus(new NoopArrangementEventBus());
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'track-1',
                    name: 'Keys',
                    kind: 'midi',
                    clips: [ClipDummy.create({ id: 'clip-1', trackId: 'track-1', type: 'midi' })],
                    devices: [olderDevice('plugin-1'), olderDevice('plugin-2')],
                }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        clipSelectionStore.set({ selectedClipId: null, selectedClipIds: [], marqueeSelection: null });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('clip edit', async () => {
        clipSelectionStore.set({ selectedClipId: 'clip-1', selectedClipIds: ['clip-1'], marqueeSelection: null });
        await run({ type: 'cutClip' });
        expect(clipIds()).toEqual([]);
        await savePortableId('plugin-1');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(clipIds()).toEqual(['clip-1']);
        expect(device('plugin-1')?.externalPluginPortableId).toBe(PORTABLE_ID);

        await redo();
        expect(clipIds()).toEqual([]);
        expect(device('plugin-1')?.externalPluginPortableId).toBe(PORTABLE_ID);
    });

    it('created track', async () => {
        await run({ type: 'duplicateTrack', payload: { trackId: 'track-1', targetTrackId: 'copy' } });
        const copyDeviceId = tracks().find((track) => track.id === 'copy')!.devices[0]!.id;
        await savePortableId(copyDeviceId);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(tracks().map((track) => track.id)).toEqual(['track-1']);

        await redo();
        expect(device(copyDeviceId)?.externalPluginPortableId).toBe(PORTABLE_ID);
    });

    // Redo paths compare a track row as JSON text against what the project reader emits.
    it('keeps a freshly added device in the reader’s field order after a save and an undo', async () => {
        pluginScanStore.set({
            ...defaultPluginScanState,
            scannedPlugins: [
                {
                    id: 'plugin-new',
                    name: 'Reverb',
                    vendor: 'Vendor',
                    format: 'clap',
                    category: 'effect',
                    path: '/plugins/reverb.clap',
                    version: '1.0',
                    descriptor_id: 'com.vendor.reverb',
                    num_inputs: 2,
                    num_outputs: 2,
                    num_parameters: 0,
                    has_custom_ui: false,
                },
            ],
        });
        onTestFinished(() => pluginScanStore.set(defaultPluginScanState));
        hostedPluginProjectIdentity.setProvider(() => 'project-1');
        await run({ type: 'loadExternalPlugin', payload: { pluginId: 'plugin-new', trackId: 'track-1' } });
        const added = tracks()[0]!.devices.at(-1)!;
        expect(added.externalPluginPortableId).toBe(PORTABLE_ID);
        clipSelectionStore.set({ selectedClipId: 'clip-1', selectedClipIds: ['clip-1'], marqueeSelection: null });
        await run({ type: 'cutClip' });
        await executeAppAction(
            {
                type: 'setExternalPluginState',
                payload: {
                    intent: 'capture',
                    deviceId: added.id,
                    stateChunk: CHUNK,
                    expectedInstanceId: added.externalInstanceId!,
                    expectedStateChunk: null,
                    portableId: PORTABLE_ID,
                },
            },
            { source: 'manual', skipMacroRecording: true }
        );

        await expect(undo()).resolves.toEqual({ headConsumed: true });

        const row = tracks()[0]!;
        const [canonical] = sanitizeTrackSnapshot({ tracks: [row], selectedTrackId: null }).tracks;
        expect(device(added.id)?.externalStateChunk).toBe(CHUNK);
        expect(JSON.stringify(row.devices)).toBe(JSON.stringify(canonical!.devices));
        expect(JSON.stringify(row)).toBe(JSON.stringify(canonical));
    });

    it('re-emits a row written out of order in the reader’s field order once the write commits', () => {
        const state = trackStore.value!;
        const { externalStateChunk, ...rest } = olderDevice('plugin-1');
        const outOfOrder: Device = { ...rest, externalPluginPortableId: PORTABLE_ID, externalStateChunk };

        trackStore.set({ ...state, tracks: [{ ...state.tracks[0]!, devices: [outOfOrder] }] });

        flushAutomergeStorageWrites();

        expect(Object.keys(device('plugin-1')!).slice(-2)).toEqual(['externalStateChunk', 'externalPluginPortableId']);
    });

    it.each<[string, AppAction]>([
        ['removed device', { type: 'removeDevice', payload: { deviceId: 'plugin-1' } }],
        ['removed track', { type: 'removeTrack', payload: { trackId: 'track-1' } }],
    ])('%s: remove, undo, save, redo, undo', async (_name, action) => {
        await run(action);
        await undo();
        await savePortableId('plugin-1');

        await redo();
        expect(device('plugin-1')).toBeUndefined();

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(device('plugin-1')?.externalPluginPortableId).toBe(PORTABLE_ID);
    });

    it('removed device: a save on its neighbour survives the undo and redo', async () => {
        await run({ type: 'removeDevice', payload: { deviceId: 'plugin-2' } });
        await savePortableId('plugin-1');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        await redo();

        expect(device('plugin-1')?.externalPluginPortableId).toBe(PORTABLE_ID);
        expect(device('plugin-2')).toBeUndefined();
    });
});
