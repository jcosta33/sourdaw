import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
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

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Track, trackStore } from '../../../stores/trackStore';
import { ArrangementEventBus, setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { hostedPluginProjectIdentity } from '../../../useCases/hostedPluginProjectIdentity';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

class NoopArrangementEventBus extends ArrangementEventBus {
    async emit(): Promise<void> {}
}

// Restoring a track drives the live engine strip, which jsdom's stubbed AudioContext cannot
// build. The subject is which instance ids the removal and its undo ask the plugin host for,
// so the engine seam is stubbed over the real barrel and the strip projection stays real.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
    getAudioDevices: vi.fn(() => Promise.resolve([])),
    getTrackAnalyser: vi.fn(() => null),
    getMasterAnalyser: vi.fn(() => null),
    createTrackStrip: vi.fn(),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    removeTrackStrip: vi.fn(),
    updateDeviceParam: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSolo: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

const pluginHostMocks = vi.hoisted(() => ({
    activateExternalPlugin: vi.fn(),
    unloadPluginCarryingLiveState: vi.fn(),
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    activateExternalPlugin: pluginHostMocks.activateExternalPlugin,
    unloadPluginCarryingLiveState: pluginHostMocks.unloadPluginCarryingLiveState,
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function hostedDevice(trackId: string, slot: number): Track['devices'][number] {
    return {
        id: `${trackId}-plugin-${slot}`,
        name: `Plugin ${slot}`,
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: `plugin-${slot}`,
        externalInstanceId: `${trackId}-instance-${slot}`,
        externalStateChunk: 'c2F2ZWQ=',
    };
}

function dummyTrack(overrides: Partial<Track> = {}): Track {
    const id = overrides.id ?? 'track-1';
    return TrackDummy.create({
        activeAlternativeId: `alt-${id}`,
        alternatives: [{ id: `alt-${id}`, name: 'Alternative 1', clips: [] }],
        ...overrides,
    });
}

function hostedTrack(id: string): Track {
    return dummyTrack({ id, name: id, kind: 'audio', devices: [hostedDevice(id, 1), hostedDevice(id, 2)] });
}

function trackIds(): string[] {
    return trackStore.value?.tracks.map((track) => track.id) ?? [];
}

function activatedInstanceIds(): string[] {
    return pluginHostMocks.activateExternalPlugin.mock.calls.map(
        ([request]) => (request as { instanceId: string }).instanceId
    );
}

// A committed action that fails afterwards rejects with a wrapper; the failing instance is named
// somewhere in its cause and aggregate chain.
function failureMessages(error: unknown): string[] {
    if (!(error instanceof Error)) {
        return [String(error)];
    }
    const nested = error instanceof AggregateError ? error.errors : [];
    return [error.message, ...[error.cause, ...nested].flatMap((inner) => (inner ? failureMessages(inner) : []))];
}

async function rejectionMessages(action: AppAction): Promise<string[]> {
    try {
        await executeAppAction(action, { source: 'manual' });
    } catch (error) {
        return failureMessages(error);
    }
    throw new Error(`expected ${action.type} to reject`);
}

const routes: ReadonlyArray<{ name: string; action: AppAction; removedTrackIds: readonly string[] }> = [
    {
        name: 'removeTrack',
        action: { type: 'removeTrack', payload: { trackId: 'track-1' } },
        removedTrackIds: ['track-1'],
    },
    { name: 'removeAllTracks', action: { type: 'removeAllTracks' }, removedTrackIds: ['track-1', 'track-2'] },
];

// Issue #6557: a removed track's hosted instances stayed loaded, with their editors open,
// until the project was replaced.
describe('track removal releases its hosted plugin instances', () => {
    beforeEach(() => {
        hostedPluginProjectIdentity.setProvider(() => undefined);
        fillAudioEngineToken();
        // Restoring a removed track rearms its committed input monitoring.
        initInputMonitoringProjectAccess();
        pluginHostMocks.activateExternalPlugin.mockReset();
        pluginHostMocks.unloadPluginCarryingLiveState.mockReset();
        pluginHostMocks.activateExternalPlugin.mockReturnValue(Promise.resolve({ status: 'active' }));
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('track removal unload integration');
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
            tracks: [hostedTrack('track-1'), hostedTrack('track-2')],
            selectedTrackId: 'track-1',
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

    for (const route of routes) {
        const expectedInstanceIds = route.removedTrackIds.flatMap((trackId) => [
            `${trackId}-instance-1`,
            `${trackId}-instance-2`,
        ]);

        it(`${route.name}: unloads every hosted instance once its track has left the project`, async () => {
            const tracksPresentAtUnload: string[][] = [];
            pluginHostMocks.unloadPluginCarryingLiveState.mockImplementation(async () => {
                tracksPresentAtUnload.push(trackIds());
            });

            await executeAppAction(route.action, { source: 'manual' });

            expect(pluginHostMocks.unloadPluginCarryingLiveState.mock.calls.map(([id]) => id)).toEqual(
                expectedInstanceIds
            );
            for (const present of tracksPresentAtUnload) {
                expect(present).not.toEqual(expect.arrayContaining([...route.removedTrackIds]));
            }
        });

        it(`${route.name}: undo reactivates every unloaded instance under its own id`, async () => {
            pluginHostMocks.unloadPluginCarryingLiveState.mockResolvedValue(undefined);
            await executeAppAction(route.action, { source: 'manual' });
            pluginHostMocks.activateExternalPlugin.mockClear();

            await undo();

            expect(trackIds()).toEqual(['track-1', 'track-2']);
            expect([...activatedInstanceIds()].sort()).toEqual([...expectedInstanceIds].sort());
        });
    }

    it('removeTrack: a failed unload is retried by the reconcile and the instances end up released', async () => {
        pluginHostMocks.unloadPluginCarryingLiveState.mockRejectedValueOnce(new Error('host gone'));
        pluginHostMocks.unloadPluginCarryingLiveState.mockResolvedValue(undefined);

        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'track-1' } }, { source: 'manual' });

        expect(pluginHostMocks.unloadPluginCarryingLiveState.mock.calls.map(([id]) => id)).toEqual([
            'track-1-instance-1',
            'track-1-instance-2',
            'track-1-instance-1',
            'track-1-instance-2',
        ]);
    });

    it('removeTrack: an unload that fails in the commit and again in the reconcile is reported', async () => {
        pluginHostMocks.unloadPluginCarryingLiveState.mockRejectedValue(new Error('host gone'));

        const messages = await rejectionMessages({ type: 'removeTrack', payload: { trackId: 'track-1' } });

        expect(messages).toContain('Plugin host teardown failed for instance track-1-instance-1: host gone');
        expect(messages).toContain('Plugin host teardown failed for instance track-1-instance-2: host gone');

        expect(trackIds()).toEqual(['track-2']);
    });

    it('removeAllTracks: one track whose unload fails does not stop the others, and the failing instance is named', async () => {
        pluginHostMocks.unloadPluginCarryingLiveState.mockImplementation((instanceId: string) =>
            instanceId === 'track-1-instance-1' ? Promise.reject(new Error('host gone')) : Promise.resolve()
        );

        const messages = await rejectionMessages({ type: 'removeAllTracks' });

        expect(messages).toContain('Plugin host teardown failed for instance track-1-instance-1: host gone');
        expect(messages.some((message) => message.includes('track-2-instance'))).toBe(false);

        // The commit releases the second track before the reconcile retries the first.
        expect(pluginHostMocks.unloadPluginCarryingLiveState.mock.calls.map(([id]) => id)).toEqual([
            'track-1-instance-1',
            'track-1-instance-2',
            'track-2-instance-1',
            'track-2-instance-2',
            'track-1-instance-1',
            'track-1-instance-2',
        ]);
    });

    it('discardCreatedTrack: unloads every hosted instance of the discarded track', async () => {
        await executeAppAction({ type: 'discardCreatedTrack', payload: { trackId: 'track-1' } }, { source: 'manual' });

        expect(trackIds()).toEqual(['track-2']);
        expect(pluginHostMocks.unloadPluginCarryingLiveState.mock.calls.map(([id]) => id)).toEqual([
            'track-1-instance-1',
            'track-1-instance-2',
        ]);
    });

    it('discardImportedStemSet: unloads every hosted instance of the discarded stems and folder', async () => {
        const folder = dummyTrack({ id: 'folder-1', name: 'folder-1', kind: 'folder' });
        const state = trackStore.value;
        if (!state) {
            throw new Error('expected the track store');
        }
        trackStore.set({ ...state, tracks: [...state.tracks, folder] });
        const guards = ['folder-1', 'track-1', 'track-2'].map((trackId) => ({
            trackId,
            generatedMidiStateGuard: {
                entityJson: JSON.stringify(trackStore.value?.tracks.find((track) => track.id === trackId)),
                midiByClipIdJson: '{}',
            },
        }));

        await executeAppAction(
            {
                type: 'discardImportedStemSet',
                payload: { folderId: 'folder-1', stemTrackIds: ['track-1', 'track-2'], guards },
            },
            { source: 'manual' }
        );

        expect(trackIds()).toEqual([]);
        expect(pluginHostMocks.unloadPluginCarryingLiveState.mock.calls.map(([id]) => id)).toEqual([
            'track-1-instance-1',
            'track-1-instance-2',
            'track-2-instance-1',
            'track-2-instance-2',
        ]);
    });

    it('removeTrack: a track whose second instance fails to unload is retried, so both instances end up released', async () => {
        // The first instance unloads, the second refuses once; the reconcile then unloads both again.
        pluginHostMocks.unloadPluginCarryingLiveState
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('host gone'))
            .mockResolvedValue(undefined);

        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'track-1' } }, { source: 'manual' });

        expect(pluginHostMocks.unloadPluginCarryingLiveState.mock.calls.map(([id]) => id)).toEqual([
            'track-1-instance-1',
            'track-1-instance-2',
            'track-1-instance-1',
            'track-1-instance-2',
        ]);
    });
});
