import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, takeLaneStore, type Track, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, hostedPluginProjectIdentity, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { macroStore, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    pushUndoEntry,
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

import { renderToClip } from '../renderToClip';

const mocks = vi.hoisted(() => ({
    activateExternalPlugin: vi.fn(),
    unloadPluginCarryingLiveState: vi.fn<(instanceId: string) => Promise<void>>(),
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    activateExternalPlugin: mocks.activateExternalPlugin,
    unloadPluginCarryingLiveState: mocks.unloadPluginCarryingLiveState,
}));

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillAudioEngineToken();
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cacheAudioBuffer: vi.fn(),
    ensureCachedAudioBuffersDurable: vi.fn(async () => ({
        status: 'durable' as const,
        isCurrent: () => true,
        release: () => undefined,
    })),
    // The redo projects the restored track onto a live strip, which jsdom's stubbed AudioContext
    // cannot build; the subject is which plugin instances that projection activates.
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    updateDeviceParam: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSolo: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function withHostedPlugin(track: Track, trackId: string): Track {
    if (track.id !== trackId) {
        return track;
    }
    const device = {
        id: 'render-plugin',
        name: 'Reverb',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'plugin-abc',
        externalInstanceId: 'render-plugin-instance',
    };
    return { ...track, devices: [...track.devices, device] };
}

function clipIds(): string[] {
    return (trackStore.value?.tracks[0]?.clips ?? []).map((clip) => clip.id);
}

function takeIdsInLiveLanes(): string[] {
    return (takeLaneStore.value?.lanes ?? []).flatMap((lane) => lane.takes.map((take) => take.id));
}

function clipIdsNamedByLiveTakes(): string[] {
    return (takeLaneStore.value?.lanes ?? []).flatMap((lane) => lane.takes.map((take) => take.clipId));
}

describe('renderToClip take restore', () => {
    beforeEach(() => {
        hostedPluginProjectIdentity.setProvider(() => undefined);
        mocks.activateExternalPlugin.mockReset();
        mocks.activateExternalPlugin.mockReturnValue(Promise.resolve({ status: 'active' }));
        mocks.unloadPluginCarryingLiveState.mockReset();
        mocks.unloadPluginCarryingLiveState.mockResolvedValue(undefined);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('render to clip take restore integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: 'track-1', name: 'Track 1', kind: 'audio' })],
            selectedTrackId: 'track-1',
        });
        addClip({ id: 'clip-1', trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip A', type: 'audio' });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        setTrackStoreState(structuredClone(defaultTrackState));
        takeLaneStore.set({ lanes: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('keeps a take on the rendered clip across undo, redo and undo, named by a live clip', async () => {
        const buffer = { length: 44100, numberOfChannels: 2, sampleRate: 44100 } as unknown as AudioBuffer;
        const rendered = await renderToClip({
            targetTrackId: 'track-1',
            startBeat: 4,
            endBeat: 8,
            tailSeconds: 0,
            buffer,
            name: 'Rendered',
        });
        if (!rendered) {
            throw new Error('expected the rendered clip');
        }

        // A take naming the rendered clip, written with no local undo entry.
        const take = {
            id: 'take-on-render',
            clipId: rendered.clipId,
            name: 'Take on render',
            startBeat: 4,
            endBeat: 8,
            selected: false,
        };
        takeLaneStore.set({ lanes: [{ id: 'lane-1', trackId: 'track-1', takes: [take], activeCompRegions: [] }] });
        flushAutomergeStorageWrites();

        await undo();
        expect(clipIds()).toEqual(['clip-1']);
        expect(takeIdsInLiveLanes()).toEqual([]);

        await redo();
        expect(takeIdsInLiveLanes()).toEqual([take.id]);
        // Restoring the take is not enough: it has to name the clip that came back.
        expect(clipIdsNamedByLiveTakes()).toEqual([rendered.clipId]);
        expect(clipIds()).toEqual(expect.arrayContaining(clipIdsNamedByLiveTakes()));

        await undo();
        expect(clipIds()).toEqual(['clip-1']);
        expect(takeIdsInLiveLanes()).toEqual([]);
    });

    it('releases the hosted plugin of the track a render created when the render is undone', async () => {
        const buffer = { length: 44100, numberOfChannels: 2, sampleRate: 44100 } as unknown as AudioBuffer;
        const rendered = await renderToClip({
            targetTrackId: 'new',
            startBeat: 4,
            endBeat: 8,
            tailSeconds: 0,
            buffer,
            name: 'Rendered',
        });
        if (!rendered) {
            throw new Error('expected the rendered clip');
        }
        const state = trackStore.value;
        const createdTrack = state?.tracks.find((track) => track.name === 'Rendered');
        if (!state || !createdTrack) {
            throw new Error('expected the render to create a track');
        }
        // The user adds a plugin to the rendered track after the render.
        setTrackStoreState({
            ...state,
            tracks: state.tracks.map((track) => withHostedPlugin(track, createdTrack.id)),
        });
        flushAutomergeStorageWrites();
        expect(mocks.unloadPluginCarryingLiveState).not.toHaveBeenCalled();

        await undo();

        expect(trackStore.value?.tracks.some((track) => track.id === createdTrack.id)).toBe(false);
        await vi.waitFor(() => {
            expect(mocks.unloadPluginCarryingLiveState.mock.calls).toEqual([['render-plugin-instance']]);
        });
    });

    it('puts the devices added to a rendered track back on redo and activates their plugins again', async () => {
        const buffer = { length: 44100, numberOfChannels: 2, sampleRate: 44100 } as unknown as AudioBuffer;
        const rendered = await renderToClip({
            targetTrackId: 'new',
            startBeat: 4,
            endBeat: 8,
            tailSeconds: 0,
            buffer,
            name: 'Rendered',
        });
        if (!rendered) {
            throw new Error('expected the rendered clip');
        }
        const state = trackStore.value;
        if (!state) {
            throw new Error('expected the track store');
        }
        setTrackStoreState({
            ...state,
            tracks: state.tracks.map((track) => withHostedPlugin(track, rendered.trackId)),
        });
        flushAutomergeStorageWrites();
        const devicesBeforeUndo = trackStore.value?.tracks.find((track) => track.id === rendered.trackId)?.devices;
        expect(devicesBeforeUndo?.map((device) => device.externalInstanceId)).toEqual(['render-plugin-instance']);

        await undo();
        expect(trackStore.value?.tracks.some((track) => track.id === rendered.trackId)).toBe(false);
        mocks.activateExternalPlugin.mockClear();

        await redo();

        const redone = trackStore.value?.tracks.find((track) => track.id === rendered.trackId);
        expect(redone?.devices).toEqual(devicesBeforeUndo);
        expect(redone?.clips.map((clip) => clip.id)).toEqual([rendered.clipId]);
        await vi.waitFor(() => {
            expect(mocks.activateExternalPlugin.mock.calls.map(([input]) => input.instanceId)).toEqual([
                'render-plugin-instance',
            ]);
        });
    });

    async function renderToNewTrack(): Promise<{ trackId: string; clipId: string }> {
        const buffer = { length: 44100, numberOfChannels: 2, sampleRate: 44100 } as unknown as AudioBuffer;
        const rendered = await renderToClip({
            targetTrackId: 'new',
            startBeat: 4,
            endBeat: 8,
            tailSeconds: 0,
            buffer,
            name: 'Rendered',
        });
        if (!rendered) {
            throw new Error('expected the rendered clip');
        }
        return rendered;
    }

    it('refuses the redo of a render whose created track was already gone when it was undone', async () => {
        const rendered = await renderToNewTrack();
        // A projection removes the rendered track before the undo.
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();

        await undo();
        await redo();

        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(0);
        expect(trackStore.value?.tracks.some((track) => track.id === rendered.trackId)).toBe(false);
    });

    it('refuses the redo when the created track id has been taken, leaving the other track untouched', async () => {
        const rendered = await renderToNewTrack();
        await undo();
        const state = trackStore.value;
        if (!state) {
            throw new Error('expected the track store');
        }
        setTrackStoreState({
            ...state,
            tracks: [...state.tracks, createTrack({ id: rendered.trackId, name: 'Taken', kind: 'audio' })],
        });
        flushAutomergeStorageWrites();

        await redo();

        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(0);
        const taken = trackStore.value?.tracks.find((track) => track.id === rendered.trackId);
        expect(taken?.name).toBe('Taken');
        expect(taken?.clips).toEqual([]);
    });

    function historyLabels(): { past: string[]; future: string[] } {
        return {
            past: (undoHistoryStore.value?.past ?? []).map((entry) => entry.label),
            future: (undoHistoryStore.value?.future ?? []).map((entry) => entry.label),
        };
    }

    function placeHostedPlugin(trackId: string): void {
        const state = trackStore.value;
        if (!state) {
            throw new Error('expected the track store');
        }
        setTrackStoreState({ ...state, tracks: state.tracks.map((track) => withHostedPlugin(track, trackId)) });
        flushAutomergeStorageWrites();
    }

    function foreignHostedDevice(): Track['devices'][number] {
        return {
            id: 'foreign-plugin',
            name: 'Delay',
            type: 'external-plugin',
            bypassed: false,
            parameterValues: {},
            externalPluginId: 'plugin-foreign',
            externalInstanceId: 'foreign-instance',
        };
    }

    type RefusalCase = {
        name: string;
        // Runs after the render's Undo, so it sets up why the Redo cannot put the render back.
        obstruct: (rendered: { trackId: string; clipId: string }) => void;
    };

    const refusalCases: readonly RefusalCase[] = [
        {
            name: 'the created track id was taken',
            obstruct: ({ trackId }) => {
                const state = trackStore.value;
                if (!state) {
                    throw new Error('expected the track store');
                }
                const taken = {
                    ...createTrack({ id: trackId, name: 'Taken', kind: 'audio' }),
                    devices: [foreignHostedDevice()],
                };
                setTrackStoreState({ ...state, tracks: [...state.tracks, taken] });
            },
        },
        {
            name: 'the rendered clip id was taken',
            obstruct: ({ clipId }) => {
                addClip({ id: clipId, trackId: 'track-1', startBeat: 0, endBeat: 1, name: 'Squatter', type: 'audio' });
            },
        },
    ];

    describe.each(refusalCases)('a refused redo, $name', ({ obstruct }) => {
        it('leaves the document and activations alone, and later undo and redo act on the entry before it', async () => {
            const earlierUndo = vi.fn();
            const earlierRedo = vi.fn();
            pushUndoEntry('Earlier edit', earlierUndo, earlierRedo);
            const rendered = await renderToNewTrack();
            placeHostedPlugin(rendered.trackId);
            await undo();
            obstruct(rendered);
            flushAutomergeStorageWrites();
            const rowsBeforeRedo = structuredClone(trackStore.value?.tracks);
            mocks.activateExternalPlugin.mockClear();
            expect(historyLabels()).toEqual({ past: ['Earlier edit'], future: ['Render to clip'] });

            await redo();

            // The refused entry is dropped, so neither stack keeps it.
            expect(historyLabels()).toEqual({ past: ['Earlier edit'], future: [] });
            expect(trackStore.value?.tracks).toEqual(rowsBeforeRedo);
            expect(mocks.activateExternalPlugin).not.toHaveBeenCalled();

            await undo();
            expect(earlierUndo).toHaveBeenCalledTimes(1);
            expect(historyLabels()).toEqual({ past: [], future: ['Earlier edit'] });
            expect(trackStore.value?.tracks).toEqual(rowsBeforeRedo);

            await redo();
            expect(earlierRedo).toHaveBeenCalledTimes(1);
            expect(historyLabels()).toEqual({ past: ['Earlier edit'], future: [] });
            expect(trackStore.value?.tracks).toEqual(rowsBeforeRedo);
            expect(mocks.activateExternalPlugin).not.toHaveBeenCalled();
        });
    });

    it('with no earlier entry, a refused redo leaves empty history and no row for the render', async () => {
        const rendered = await renderToNewTrack();
        placeHostedPlugin(rendered.trackId);
        await undo();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        mocks.activateExternalPlugin.mockClear();

        await redo();
        await undo();
        await redo();

        expect(historyLabels()).toEqual({ past: [], future: [] });
        expect(trackStore.value?.tracks).toEqual([]);
        expect(mocks.activateExternalPlugin).not.toHaveBeenCalled();
    });

    it('keeps the device list and one live instance per redo across repeated undo and redo rounds', async () => {
        const rendered = await renderToNewTrack();
        placeHostedPlugin(rendered.trackId);
        const trackOf = () => trackStore.value?.tracks.find((track) => track.id === rendered.trackId);
        const devicesBeforeUndo = structuredClone(trackOf()?.devices);
        expect(devicesBeforeUndo?.map((device) => device.externalInstanceId)).toEqual(['render-plugin-instance']);
        const instanceCalls = (
            mock: typeof mocks.activateExternalPlugin | typeof mocks.unloadPluginCarryingLiveState
        ) =>
            mock.mock.calls.filter(
                ([arg]) => arg === 'render-plugin-instance' || arg?.instanceId === 'render-plugin-instance'
            ).length;

        for (let round = 1; round <= 4; round += 1) {
            await undo();
            expect(trackOf()).toBeUndefined();
            await vi.waitFor(() => {
                expect(instanceCalls(mocks.unloadPluginCarryingLiveState)).toBe(round);
            });

            await redo();
            expect(trackOf()?.devices).toEqual(devicesBeforeUndo);
            expect(trackOf()?.clips.map((clip) => clip.id)).toEqual([rendered.clipId]);
            await vi.waitFor(() => {
                expect(instanceCalls(mocks.activateExternalPlugin)).toBe(round);
            });
            expect(instanceCalls(mocks.unloadPluginCarryingLiveState)).toBe(round);
        }
    });

    it('puts back a device placed after an earlier undo and redo, activating both plugins', async () => {
        const rendered = await renderToNewTrack();
        placeHostedPlugin(rendered.trackId);
        await undo();
        await redo();
        const state = trackStore.value;
        if (!state) {
            throw new Error('expected the track store');
        }
        const second = {
            id: 'render-plugin-2',
            name: 'Delay',
            type: 'external-plugin',
            bypassed: false,
            parameterValues: {},
            externalPluginId: 'plugin-def',
            externalInstanceId: 'render-plugin-2-instance',
        };
        setTrackStoreState({
            ...state,
            tracks: state.tracks.map((track) =>
                track.id === rendered.trackId ? { ...track, devices: [...track.devices, second] } : track
            ),
        });
        flushAutomergeStorageWrites();
        const trackOf = () => trackStore.value?.tracks.find((track) => track.id === rendered.trackId);
        const devicesBeforeSecondUndo = structuredClone(trackOf()?.devices);
        expect(devicesBeforeSecondUndo?.map((device) => device.id)).toEqual(['render-plugin', 'render-plugin-2']);

        await undo();
        mocks.activateExternalPlugin.mockClear();
        await redo();

        expect(trackOf()?.devices).toEqual(devicesBeforeSecondUndo);
        expect(trackOf()?.clips.map((clip) => clip.id)).toEqual([rendered.clipId]);
        await vi.waitFor(() => {
            expect(mocks.activateExternalPlugin.mock.calls.map(([input]) => input.instanceId)).toEqual([
                'render-plugin-instance',
                'render-plugin-2-instance',
            ]);
        });
    });

    it('refuses the redo when it cannot re-create its clip', async () => {
        const buffer = { length: 44100, numberOfChannels: 2, sampleRate: 44100 } as unknown as AudioBuffer;
        const rendered = await renderToClip({
            targetTrackId: 'track-1',
            startBeat: 4,
            endBeat: 8,
            tailSeconds: 0,
            buffer,
            name: 'Rendered',
        });
        if (!rendered) {
            throw new Error('expected the rendered clip');
        }
        const take = {
            id: 'take-on-render',
            clipId: rendered.clipId,
            name: 'Take on render',
            startBeat: 4,
            endBeat: 8,
            selected: false,
        };
        takeLaneStore.set({ lanes: [{ id: 'lane-1', trackId: 'track-1', takes: [take], activeCompRegions: [] }] });
        flushAutomergeStorageWrites();

        await undo();

        // A projection removes the target track, and the take lane with it.
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        flushAutomergeStorageWrites();

        await redo();

        // The redo refused: a not-applied redo drops its entry rather than moving it to
        // `past`, which is what tells this refusal apart from a redo that ran and merely
        // restored nothing.
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(0);
        // Nothing was re-created, so no lane may come back for a track that is gone.
        expect(clipIds()).toEqual([]);
        expect(takeIdsInLiveLanes()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
    });
});
