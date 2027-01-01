import { getObjectId, toJS } from '@automerge/automerge';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerDeviceStatePorts } from '#/app/registerDeviceStatePorts';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    countPendingAutomergeStorageWrites,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
    runOutsideAutomergeStoragePublisherScope,
} from '#/infra/store/storage/createAutomergeStorage';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import { defaultTrackState, trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { leaveSession } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, getHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    isAppActionConflictError,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import {
    compactProject,
    createCrdtDoc,
    getCrdtDoc,
    loadCrdtProject,
    mutateCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { toToasterKitState } from '../../models/ToasterKitState';
import { isToasterPadTrackId } from '../../models/ToasterPadTrackId';
import { compileToasterTrackStackActions } from '../compileToasterTrackStackActions';
import { createDefaultToasterDeviceState } from '../createDefaultToasterDeviceState';
import { getToasterPresetKit } from '../getToasterPresetKit';
import { selectToasterFactoryKit } from '../selectToasterFactoryKit';

function snapshotRoot(): { tracks: TrackStoreState } {
    const document = getCrdtDoc<{ tracks: TrackStoreState }>('root');
    if (!document) {
        throw new Error('Missing root document');
    }
    return toJS(document);
}

function snapshotTracks(): TrackStoreState['tracks'] {
    return snapshotRoot().tracks.tracks;
}

const race = vi.hoisted((): { beforeBatch: (() => void) | null; beforeCommit: (() => void) | null } => ({
    beforeBatch: null,
    beforeCommit: null,
}));
vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...original,
        executeAppActionBatch: async (...args: Parameters<typeof original.executeAppActionBatch>) => {
            const beforeBatch = race.beforeBatch;
            race.beforeBatch = null;
            beforeBatch?.();
            const [actions, options] = args;
            const beforeCommit = race.beforeCommit;
            race.beforeCommit = null;
            let batchOptions: Parameters<typeof original.executeAppActionBatch>[1] = options;
            if (beforeCommit) {
                batchOptions = {
                    ...options,
                    onProjectCommitPrepared: (result) => {
                        options?.onProjectCommitPrepared?.(result);
                        runOutsideAutomergeStoragePublisherScope(beforeCommit);
                    },
                };
            }
            return original.executeAppActionBatch(actions, batchOptions);
        },
    };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getTrackStrip: () => undefined,
    initializeTrackStripFromSnapshot: () => ({
        acceptance: 'accepted',
        application: 'applied',
        correlation: { appRevision: 1, projectRevision: 'project' },
        runtimeRevision: 1,
    }),
    setTrackMute: () => undefined,
    setTrackSoloGate: () => undefined,
    updateDeviceParam: () => undefined,
}));

registerKernelPorts();
registerDeviceStatePorts();
registerDeviceEnginePorts();
setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
setNotificationEventBus(
    createEventBus<{ 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload }>()
);

function seed808(
    scenario: 'normal' | 'custom' | 'incomplete' | 'non-generated' | 'wrong-kind' | 'misrouted' = 'normal'
) {
    const source = getToasterPresetKit('808-classic');
    if (!source) {
        throw new Error('Missing 808 kit');
    }
    const parent = createTrack({ id: 'drums', name: 'Drums', kind: 'midi', withoutDefaultDevice: true });
    const children = source.pads.map((pad, index) => {
        const id =
            scenario === 'non-generated'
                ? `user-pad-${index}`
                : `toaster-pad-track-${index.toString(16).padStart(8, '0')}`;
        return {
            ...createTrack({
                id,
                name: index === 5 && scenario === 'custom' ? 'My rim' : pad.name,
                kind: index === 5 && scenario === 'wrong-kind' ? 'audio' : 'midi',
                withoutDefaultDevice: true,
            }),
            parentId: parent.id,
            outputId: index === 5 && scenario === 'misrouted' ? 'master' : parent.id,
        };
    });
    if (scenario === 'incomplete') {
        children.pop();
    }
    trackStore.set({
        ...defaultTrackState,
        tracks: [
            {
                ...parent,
                devices: [
                    {
                        id: 'toaster',
                        type: 'toaster',
                        name: 'Toaster',
                        bypassed: false,
                        parameterValues: {},
                        deviceState: toToasterKitState(source),
                    },
                ],
            },
            ...children,
        ],
    });
    flushAutomergeStorageWrites();
    return { source, children };
}

describe('factory kit pad track names', () => {
    let indexedDb: ReturnType<typeof installTransactionalIndexedDb>;
    beforeAll(() => {
        indexedDb = installTransactionalIndexedDb();
    });
    beforeEach(async () => {
        setArrangementEventBus({ emit: () => Promise.resolve() });
        fillAudioEngineToken();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        clearUndoHistory();
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        resetCrdtProjectAuthority('toaster-pad-track-names');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        await compactProject();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    });
    afterEach(() => {
        race.beforeBatch = null;
        race.beforeCommit = null;
        clearUndoHistory();
        clearHandlerRegistry();
        removeCrdtDoc('root');
    });
    afterAll(async () => {
        await indexedDb.dispose();
    });

    it('renames generated Plain Bread pad tracks when selecting Rye 909', async () => {
        trackStore.set({ ...defaultTrackState, tracks: [] });
        const plan = compileToasterTrackStackActions();
        const target = getToasterPresetKit('909-punchy');
        if (!plan || !target || !plan.deviceIds[0]) {
            throw new Error('Missing Toaster stack or kit');
        }
        const result = await executeAppActionBatch([...plan.actions], {
            groupId: 'create-kit',
            groupLabel: plan.groupLabel,
            source: 'manual',
        });
        expect(result).not.toHaveProperty('reason');
        const before = trackStore.value?.tracks.filter((track) => track.parentId === plan.trackId);
        expect(before).toHaveLength(16);
        expect([before?.[5]?.name, before?.[14]?.name, before?.[15]?.name]).toEqual(['Rim', 'FM Block', 'FM Bell']);
        const original = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find(
            (track) => track.id === plan.trackId
        );
        expect(original?.devices[0]?.deviceState).toEqual(createDefaultToasterDeviceState());
        await selectToasterFactoryKit(plan.deviceIds[0], '909-punchy');
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const parent = raw?.find((track) => track.id === plan.trackId);
        expect(parent?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(trackStore.value?.tracks).toEqual(raw);
        const children = raw?.filter((track) => track.parentId === plan.trackId);
        expect([children?.[5]?.name, children?.[14]?.name, children?.[15]?.name]).toEqual([
            target.pads[5]?.name,
            target.pads[14]?.name,
            target.pads[15]?.name,
        ]);
        await undo();
        expect(
            getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find((track) => track.id === plan.trackId)
                ?.devices[0]?.deviceState
        ).toEqual(createDefaultToasterDeviceState());
        expect(
            trackStore.value?.tracks.filter((track) => track.parentId === plan.trackId).map((track) => track.name)
        ).toEqual(before?.map((track) => track.name));
        await redo();
        expect(
            getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find((track) => track.id === plan.trackId)
                ?.devices[0]?.deviceState
        ).toEqual(toToasterKitState(target));
        expect(
            trackStore.value?.tracks.filter((track) => track.parentId === plan.trackId).map((track) => track.name)
        ).toEqual(target.pads.map((pad) => pad.name));
    });

    it('renames the routed children when selecting Rye 909', async () => {
        seed808();
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing 909 kit');
        }
        await selectToasterFactoryKit('toaster', '909-punchy');
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(trackStore.value?.tracks).toEqual(raw);
        expect(raw?.slice(1).map((track) => track.name)).toEqual(target.pads.map((pad) => pad.name));
    });

    it.each(['custom', 'incomplete'] as const)('preserves %s child labels when switching kits', async (scenario) => {
        const { source, children } = seed808(scenario);
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing 909 kit');
        }
        await selectToasterFactoryKit('toaster', '909-punchy');
        const result = trackStore.value?.tracks.slice(1) ?? [];
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        let expectedHistoryPastLength = 1;
        if (scenario === 'custom') {
            expectedHistoryPastLength += source.pads.filter(
                (pad, index) => index !== 5 && pad.name !== target.pads[index]?.name
            ).length;
        }
        expect.soft(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect
            .soft(raw?.slice(1).map((track) => [track.id, track.outputId]))
            .toEqual(children.map((track) => [track.id, 'drums']));
        expect.soft(undoHistoryStore.value?.past.length).toBe(expectedHistoryPastLength);
        expect(result[5]?.name).toBe(scenario === 'custom' ? 'My rim' : 'Rim');
        expect(result[14]?.name).toBe(scenario === 'custom' ? target.pads[14]?.name : source.pads[14]?.name);
    });

    it('undoes and redoes a kit change when a preserved custom label equals the selected pad name', async () => {
        const { source, children } = seed808();
        const target = getToasterPresetKit('909-punchy');
        const selectedName = target?.pads[5]?.name;
        if (!target || selectedName === undefined) {
            throw new Error('Missing 909 kit');
        }
        expect(source.pads[5]?.name).not.toBe(selectedName);
        const state = trackStore.value;
        const customChildId = children[5]?.id;
        if (!state || !customChildId) {
            throw new Error('Missing seeded tracks');
        }
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) =>
                track.id === customChildId ? { ...track, name: selectedName } : track
            ),
        });
        flushAutomergeStorageWrites();
        const read = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const before = read();
        if (!before) {
            throw new Error('Missing raw tracks');
        }
        expect(trackStore.value?.tracks).toEqual(before);
        expect(before.find((track) => track.id === customChildId)?.name).toBe(selectedName);
        const identities = before.map((track) => getObjectId(track));
        const routes = before.map((track) => [track.id, track.parentId, track.outputId]);

        await selectToasterFactoryKit('toaster', '909-punchy');
        const selected = read();
        expect(selected?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(selected?.filter((track) => track.parentId === 'drums').map((track) => track.name)).toEqual(
            target.pads.map((pad) => pad.name)
        );
        expect(trackStore.value?.tracks).toEqual(selected);
        const forwardHistory = undoHistoryStore.value?.past.length ?? 0;
        expect(forwardHistory).toBeGreaterThan(0);

        const undoResult = await undo();
        expect(undoResult.headConsumed).toBe(true);
        const undone = read();
        expect(undone?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect(undone?.filter((track) => track.parentId === 'drums').map((track) => track.name)).toEqual(
            source.pads.map((pad, index) => (index === 5 ? selectedName : pad.name))
        );
        expect(undone?.find((track) => track.id === customChildId)?.name).toBe(selectedName);
        expect(undone?.map((track) => [track.id, track.parentId, track.outputId])).toEqual(routes);
        expect(undone?.map((track) => getObjectId(track))).toEqual(identities);
        expect(trackStore.value?.tracks).toEqual(undone);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(forwardHistory);

        await redo();
        const redone = read();
        expect(redone?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(redone?.filter((track) => track.parentId === 'drums').map((track) => track.name)).toEqual(
            target.pads.map((pad) => pad.name)
        );
        expect(redone?.map((track) => [track.id, track.parentId, track.outputId])).toEqual(routes);
        expect(redone?.map((track) => getObjectId(track))).toEqual(identities);
        expect(trackStore.value?.tracks).toEqual(redone);
        expect(undoHistoryStore.value?.past).toHaveLength(forwardHistory);
        expect(undoHistoryStore.value?.future).toHaveLength(0);
    });

    it('does not overwrite a peer rename that reaches the raw document before the batch', async () => {
        const { source, children } = seed808();
        race.beforeBatch = () =>
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (document) => {
                    const child = document.tracks.tracks.find((track) => track.id === children[5]?.id);
                    if (!child) {
                        throw new Error('Missing peer child');
                    }
                    child.name = 'Peer rim';
                },
            });
        await selectToasterFactoryKit('toaster', '909-punchy');
        expect(
            getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find((track) => track.id === children[5]?.id)
                ?.name
        ).toBe('Peer rim');
        expect(getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks[0]?.devices[0]?.deviceState).toEqual(
            toToasterKitState(source)
        );
        expect(undoHistoryStore.value?.past ?? []).toEqual([]);
    });

    it('replays grouped chained guarded renames', async () => {
        const track = createTrack({ id: 'chain', name: 'A', kind: 'midi', withoutDefaultDevice: true });
        trackStore.set({ ...defaultTrackState, tracks: [track] });
        flushAutomergeStorageWrites();
        const result = await executeAppActionBatch(
            [
                { type: 'renameTrack', payload: { trackId: 'chain', expectedName: 'A', name: 'B' } },
                { type: 'renameTrack', payload: { trackId: 'chain', expectedName: 'B', name: 'C' } },
            ],
            { groupId: 'chained-renames', source: 'manual' }
        );
        expect(result, JSON.stringify(result)).toMatchObject({ status: 'committed' });
        const rawName = () =>
            getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find((track) => track.id === 'chain')?.name;
        expect(rawName()).toBe('C');
        await undo();
        expect(rawName()).toBe('A');
        await redo();
        expect(rawName()).toBe('C');
    });

    it('keeps a peer rename arriving after batch preparation and refuses the whole kit change', async () => {
        const { source, children } = seed808();
        let called = false;
        race.beforeCommit = () => {
            called = true;
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (document) => {
                    const child = document.tracks.tracks.find((track) => track.id === children[5]?.id);
                    if (!child) {
                        throw new Error('Missing peer child');
                    }
                    child.name = 'Peer rim';
                },
            });
        };
        await selectToasterFactoryKit('toaster', '909-punchy');
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect(called).toBe(true);
        expect(raw?.find((track) => track.id === children[5]?.id)?.name).toBe('Peer rim');
        expect(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect(undoHistoryStore.value?.past ?? []).toEqual([]);
    });

    it('replays a planned create and guarded rename', async () => {
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        const result = await executeAppActionBatch(
            [
                {
                    type: 'addTrack',
                    payload: {
                        id: 'created',
                        initialAlternativeId: 'created-alt',
                        name: 'A',
                        kind: 'midi',
                        withoutDefaultDevice: true,
                    },
                },
                { type: 'renameTrack', payload: { trackId: 'created', expectedName: 'A', name: 'B' } },
            ],
            { groupId: 'created-rename', source: 'manual' }
        );
        expect(result, JSON.stringify(result)).toMatchObject({ status: 'committed' });
        const rawName = () =>
            getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find((track) => track.id === 'created')
                ?.name;
        expect(rawName()).toBe('B');
        await undo();
        expect(rawName()).toBeUndefined();
        await redo();
        expect(rawName()).toBe('B');
    });

    it('preserves a raw peer rename and the selected kit when grouped undo conflicts', async () => {
        const { children } = seed808();
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing 909 kit');
        }
        await selectToasterFactoryKit('toaster', '909-punchy');
        mutateCrdtDoc<{ tracks: TrackStoreState }>({
            id: 'root',
            changeFn: (document) => {
                const child = document.tracks.tracks.find((track) => track.id === children[5]?.id);
                if (!child) {
                    throw new Error('Missing peer child');
                }
                child.name = 'Peer rim';
            },
        });
        await undo();
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect(raw?.find((track) => track.id === children[5]?.id)?.name).toBe('Peer rim');
        expect(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(undoHistoryStore.value?.past.length).toBeGreaterThan(0);
    });

    it('refuses a kit change when raw child order changes before admission', async () => {
        const { source, children } = seed808();
        race.beforeBatch = () =>
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (document) => {
                    const first = document.tracks.tracks.findIndex((track) => track.id === children[5]?.id);
                    const second = document.tracks.tracks.findIndex((track) => track.id === children[6]?.id);
                    const [moved] = document.tracks.tracks.splice(first, 1);
                    if (!moved || second < 0) {
                        throw new Error('Missing peer children');
                    }
                    document.tracks.tracks.splice(second, 0, moved);
                },
            });
        await selectToasterFactoryKit('toaster', '909-punchy');
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect(raw?.find((track) => track.id === children[5]?.id)?.name).toBe(source.pads[5]?.name);
    });

    it('restores the selected kit and child labels after document reopen', async () => {
        seed808();
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing 909 kit');
        }
        await selectToasterFactoryKit('toaster', '909-punchy');
        flushAutomergeStorageWrites();
        await vi.waitFor(() => expect(countPendingAutomergeStorageWrites()).toBe(0));
        await compactProject();
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        removeCrdtDoc('root');
        createCrdtDoc('root');
        expect(await loadCrdtProject()).toBe(true);
        projectCrdtToStores({ resetProjections: true });
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(raw?.slice(1).map((track) => track.name)).toEqual(target.pads.map((pad) => pad.name));
        expect(trackStore.value?.tracks).toEqual(raw);
    });

    it('executes and replays a single guarded rename', async () => {
        const track = createTrack({ id: 'solo', name: 'A', kind: 'midi', withoutDefaultDevice: true });
        trackStore.set({ ...defaultTrackState, tracks: [track] });
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 'solo', expectedName: 'A', name: 'B' } });
        const rawName = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks[0]?.name;
        expect(rawName()).toBe('B');
        await undo();
        expect(rawName()).toBe('A');
        await redo();
        expect(rawName()).toBe('B');
    });

    it('refuses a standalone guarded rename when the raw name diverges from the projection', async () => {
        const track = createTrack({ id: 'solo', name: 'A', kind: 'midi', withoutDefaultDevice: true });
        trackStore.set({ ...defaultTrackState, tracks: [track] });
        flushAutomergeStorageWrites();
        mutateCrdtDoc<{ tracks: TrackStoreState }>({
            id: 'root',
            changeFn: (document) => {
                const target = document.tracks.tracks.find((candidate) => candidate.id === 'solo');
                if (!target) {
                    throw new Error('Missing track');
                }
                target.name = 'Collaborator Name';
            },
        });
        const readRawName = () =>
            getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find((candidate) => candidate.id === 'solo')
                ?.name;
        const readProjectedName = () => trackStore.value?.tracks.find((candidate) => candidate.id === 'solo')?.name;
        expect(readRawName()).toBe('Collaborator Name');
        expect(readProjectedName()).toBe('A');
        const historyBefore = {
            past: undoHistoryStore.value?.past.length ?? 0,
            future: undoHistoryStore.value?.future.length ?? 0,
        };
        let error: unknown;
        try {
            await executeAppAction({
                type: 'renameTrack',
                payload: { trackId: 'solo', expectedName: 'A', name: 'B' },
            });
        } catch (error_) {
            error = error_;
        }
        expect(isAppActionConflictError(error)).toBe(true);
        expect(readRawName()).toBe('Collaborator Name');
        expect(readProjectedName()).toBe('A');
        expect(undoHistoryStore.value?.past.length).toBe(historyBefore.past);
        expect(undoHistoryStore.value?.future.length).toBe(historyBefore.future);
    });

    it('refuses a standalone guarded rename whose expectedName disagrees with the authoritative name', async () => {
        const track = createTrack({
            id: 'solo-mismatch',
            name: 'Collaborator Name',
            kind: 'midi',
            withoutDefaultDevice: true,
        });
        trackStore.set({ ...defaultTrackState, tracks: [track] });
        flushAutomergeStorageWrites();
        const readRawTrack = () =>
            getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find(
                (candidate) => candidate.id === 'solo-mismatch'
            );
        const readProjectedName = () =>
            trackStore.value?.tracks.find((candidate) => candidate.id === 'solo-mismatch')?.name;
        const rawBefore = readRawTrack();
        if (!rawBefore) {
            throw new Error('Missing track');
        }
        const identityBefore = getObjectId(rawBefore);
        expect(readProjectedName()).toBe('Collaborator Name');
        const historyBefore = {
            past: undoHistoryStore.value?.past.length ?? 0,
            future: undoHistoryStore.value?.future.length ?? 0,
        };
        let error: unknown;
        try {
            await executeAppAction({
                type: 'renameTrack',
                payload: { trackId: 'solo-mismatch', expectedName: 'Lead', name: 'Old Name' },
            });
        } catch (error_) {
            error = error_;
        }
        expect(isAppActionConflictError(error)).toBe(true);
        const rawAfter = readRawTrack();
        expect(rawAfter?.name).toBe('Collaborator Name');
        expect(rawAfter && getObjectId(rawAfter)).toBe(identityBefore);
        expect(readProjectedName()).toBe('Collaborator Name');
        expect(undoHistoryStore.value?.past.length).toBe(historyBefore.past);
        expect(undoHistoryStore.value?.future.length).toBe(historyBefore.future);
    });

    it('executes a guarded rename in an isolated preview without writing the live project', () => {
        const track = createTrack({ id: 'preview', name: 'A', kind: 'midi', withoutDefaultDevice: true });
        trackStore.set({ ...defaultTrackState, tracks: [track] });
        flushAutomergeStorageWrites();
        const doc = getCrdtDoc<Record<string, unknown>>('root');
        if (!doc) {
            throw new Error('Missing root');
        }
        const preview = createAutomergeStoragePreview(new Map([['root', doc]]));
        const action = { type: 'renameTrack', payload: { trackId: 'preview', expectedName: 'A', name: 'B' } } as const;
        const handler = getArrangementHandlers().renameTrack;
        try {
            preview.scope(() => {
                const context = { actions: [action], actionIndex: 0, executionMode: 'isolated-preview' } as const;
                expect(handler.validate?.(action, context)).toBe(true);
                expect(handler.execute(action, context)).toMatchObject({ status: 'written' });
                expect(trackStore.value?.tracks[0]?.name).toBe('B');
            });
            expect(getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks[0]?.name).toBe('A');
        } finally {
            preview.release();
        }
    });

    it('refuses the whole kit change when a peer inserts a child at the commit boundary', async () => {
        const { source, children } = seed808();
        const peer = {
            ...createTrack({ id: 'peer-child', name: 'Peer', kind: 'midi', withoutDefaultDevice: true }),
            parentId: 'drums',
            outputId: 'drums',
        };
        let called = false;
        race.beforeCommit = () => {
            called = true;
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (document) => {
                    const index = document.tracks.tracks.findIndex((track) => track.id === children[5]?.id);
                    if (index < 0) {
                        throw new Error('Missing managed child');
                    }
                    document.tracks.tracks.splice(index, 0, peer);
                },
            });
        };
        await selectToasterFactoryKit('toaster', '909-punchy');
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect(called).toBe(true);
        expect(raw?.find((track) => track.id === peer.id)).toMatchObject(peer);
        expect(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect(children.map((child) => raw?.find((track) => track.id === child.id)?.name)).toEqual(
            source.pads.map((pad) => pad.name)
        );
        expect(undoHistoryStore.value?.past ?? []).toEqual([]);
    });

    it('keeps an unrelated peer edit while committing kit and managed labels', async () => {
        seed808();
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing 909 kit');
        }
        const other = createTrack({ id: 'other', name: 'Other', kind: 'midi', withoutDefaultDevice: true });
        const state = trackStore.value;
        if (!state) {
            throw new Error('Missing tracks');
        }
        trackStore.set({ ...state, tracks: [...state.tracks, other] });
        flushAutomergeStorageWrites();
        let called = false;
        race.beforeCommit = () => {
            called = true;
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (document) => {
                    const track = document.tracks.tracks.find((candidate) => candidate.id === 'other');
                    if (!track) {
                        throw new Error('Missing other track');
                    }
                    track.name = 'Peer other';
                },
            });
        };
        await selectToasterFactoryKit('toaster', '909-punchy');
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect(called).toBe(true);
        expect(raw?.find((track) => track.id === 'other')?.name).toBe('Peer other');
        expect(raw?.find((track) => track.id === 'drums')?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(raw?.filter((track) => track.parentId === 'drums').map((track) => track.name)).toEqual(
            target.pads.map((pad) => pad.name)
        );
    });

    it('refuses grouped undo when a peer inserts a child before projection', async () => {
        const { children } = seed808();
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing 909 kit');
        }
        await selectToasterFactoryKit('toaster', '909-punchy');
        const peer = {
            ...createTrack({ id: 'peer-child', name: 'Peer', kind: 'midi', withoutDefaultDevice: true }),
            parentId: 'drums',
            outputId: 'drums',
        };
        mutateCrdtDoc<{ tracks: TrackStoreState }>({
            id: 'root',
            changeFn: (document) => {
                const index = document.tracks.tracks.findIndex((track) => track.id === children[5]?.id);
                if (index < 0) {
                    throw new Error('Missing managed child');
                }
                document.tracks.tracks.splice(index, 0, peer);
            },
        });
        await undo();
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect(raw?.find((track) => track.id === peer.id)).toMatchObject(peer);
        expect(raw?.find((track) => track.id === 'drums')?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(children.map((child) => raw?.find((track) => track.id === child.id)?.name)).toEqual(
            target.pads.map((pad) => pad.name)
        );
        expect(undoHistoryStore.value?.past.length).toBeGreaterThan(0);
    });

    it('refuses grouped undo when a peer inserts a child after the kit write is staged', async () => {
        const { children } = seed808();
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing 909 kit');
        }
        await selectToasterFactoryKit('toaster', '909-punchy');
        const peer = {
            ...createTrack({ id: 'peer-late', name: 'Peer', kind: 'midi', withoutDefaultDevice: true }),
            parentId: 'drums',
            outputId: 'drums',
        };
        const handlers = getHandlerMap();
        const original = handlers.setToasterFactoryKit;
        if (!original) {
            throw new Error('Missing kit handler');
        }
        if (original.previewExecution !== 'isolated-project') {
            throw new Error('Missing preview-certified kit handler');
        }
        let called = false;
        handlers.setToasterFactoryKit = {
            ...original,
            execute: (action, context) => {
                const result = original.execute(action, context);
                runOutsideAutomergeStoragePublisherScope(() =>
                    mutateCrdtDoc<{ tracks: TrackStoreState }>({
                        id: 'root',
                        changeFn: (document) => {
                            const index = document.tracks.tracks.findIndex((track) => track.id === children[5]?.id);
                            if (index < 0) {
                                throw new Error('Missing managed child');
                            }
                            document.tracks.tracks.splice(index, 0, peer);
                            called = true;
                        },
                    })
                );
                return result;
            },
        };
        try {
            await undo();
        } finally {
            handlers.setToasterFactoryKit = original;
        }
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect(called).toBe(true);
        expect(raw?.find((track) => track.id === peer.id)).toMatchObject(peer);
        expect(raw?.find((track) => track.id === 'drums')?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(children.map((child) => raw?.find((track) => track.id === child.id)?.name)).toEqual(
            target.pads.map((pad) => pad.name)
        );
        expect(undoHistoryStore.value?.past.length).toBeGreaterThan(0);
    });
    it('refuses a stale raw cohort before selecting a kit', async () => {
        const { source, children } = seed808();
        const sourceChild = children[5];
        if (!sourceChild) {
            throw new Error('Missing child');
        }
        const detached = structuredClone(sourceChild);
        mutateCrdtDoc<{ tracks: TrackStoreState }>({
            id: 'root',
            changeFn: (document) => {
                const i = document.tracks.tracks.findIndex((track) => track.id === children[5]?.id);
                document.tracks.tracks.splice(i, 1);
                document.tracks.tracks.splice(i + 1, 0, detached);
            },
        });
        const before = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const expected = snapshotTracks();
        const projectedOrder = trackStore.value?.tracks.map((track) => track.id);
        expect(before?.map((track) => track.id)).not.toEqual(projectedOrder);
        const peer = before?.find((track) => track.id === children[5]?.id);
        if (!peer) {
            throw new Error('Missing peer');
        }
        const peerId = getObjectId(peer);
        await selectToasterFactoryKit('toaster', '909-punchy');
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect.soft(raw).toEqual(expected);
        const afterPeer = raw?.find((track) => track.id === children[5]?.id);
        expect.soft(afterPeer && getObjectId(afterPeer)).toBe(peerId);
        expect.soft(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect.soft(undoHistoryStore.value?.past ?? []).toEqual([]);
    });

    it('refuses a same-ID peer replacement during selection', async () => {
        const { source, children } = seed808();
        const id = children[5]?.id;
        const before = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find((track) => track.id === id);
        if (!before) {
            throw new Error('Missing child');
        }
        const oldId = getObjectId(before);
        const detached = snapshotTracks().find((track) => track.id === id);
        if (!detached) {
            throw new Error('Missing child');
        }
        const projectedOrder = trackStore.value?.tracks.map((track) => track.id);
        const selection = selectToasterFactoryKit('toaster', '909-punchy');
        mutateCrdtDoc<{ tracks: TrackStoreState }>({
            id: 'root',
            changeFn: (document) => {
                const i = document.tracks.tracks.findIndex((track) => track.id === id);
                document.tracks.tracks.splice(i, 1, { ...detached, gain: 0.31 });
            },
        });
        const peer = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find((track) => track.id === id);
        if (!peer) {
            throw new Error('Missing peer');
        }
        const peerId = getObjectId(peer);
        expect(peerId).not.toBeNull();
        expect(peerId).not.toBe(oldId);
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(projectedOrder);
        expect(trackStore.value?.tracks.find((track) => track.id === id)?.gain).not.toBe(0.31);
        const expected = snapshotRoot();
        await selection;
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect.soft(raw).toEqual(expected.tracks.tracks);
        const afterPeer = raw?.find((track) => track.id === id);
        expect.soft(afterPeer && getObjectId(afterPeer)).toBe(peerId);
        expect.soft(raw?.find((track) => track.id === id)?.gain).toBe(0.31);
        expect.soft(raw?.find((track) => track.id === id)?.name).toBe(source.pads[5]?.name);
        expect(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect(undoHistoryStore.value?.past ?? []).toEqual([]);
    });
    it('preserves mismatched names on a settled reordered stack through undo and redo', async () => {
        const { source, children } = seed808();
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing kit');
        }
        const state = trackStore.value;
        if (!state) {
            throw new Error('Missing tracks');
        }
        const tracks = [...state.tracks];
        const first = tracks.findIndex((track) => track.id === children[5]?.id);
        const second = tracks.findIndex((track) => track.id === children[6]?.id);
        const a = tracks[first];
        const b = tracks[second];
        if (!a || !b) {
            throw new Error('Missing children');
        }
        tracks[first] = b;
        tracks[second] = a;
        trackStore.set({ ...state, tracks });
        flushAutomergeStorageWrites();
        expect(getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.map((track) => track.id)).toEqual(
            tracks.map((track) => track.id)
        );
        await selectToasterFactoryKit('toaster', '909-punchy');
        const read = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect(read()?.find((track) => track.id === children[5]?.id)?.name).toBe(source.pads[5]?.name);
        expect(read()?.find((track) => track.id === children[6]?.id)?.name).toBe(source.pads[6]?.name);
        expect(read()?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(read()?.find((track) => track.id === children[14]?.id)?.name).toBe(target.pads[14]?.name);
        expect(read()?.map((track) => [track.id, track.outputId])).toEqual(
            tracks.map((track) => [track.id, track.outputId])
        );
        await undo();
        expect(read()?.map((track) => track.name)).toEqual(tracks.map((track) => track.name));
        expect(read()?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        await redo();
        expect(read()?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(read()?.find((track) => track.id === children[5]?.id)?.name).toBe(source.pads[5]?.name);
        expect(read()?.find((track) => track.id === children[6]?.id)?.name).toBe(source.pads[6]?.name);
    });
    it('refuses selection when a stale incomplete projection hides a raw pad child', async () => {
        const { source, children } = seed808('incomplete');
        const lastPad = source.pads[15];
        if (!lastPad) {
            throw new Error('Missing factory pad');
        }
        const peer = {
            ...createTrack({
                id: 'toaster-pad-track-0000000f',
                name: lastPad.name,
                kind: 'midi',
                withoutDefaultDevice: true,
            }),
            parentId: 'drums',
            outputId: 'drums',
        };
        mutateCrdtDoc<{ tracks: TrackStoreState }>({
            id: 'root',
            changeFn: (document) => {
                document.tracks.tracks.push(peer);
            },
        });
        const before = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const rawPeer = before?.find((track) => track.id === peer.id);
        if (!before || !rawPeer) {
            throw new Error('Missing raw peer');
        }
        const peerIdentity = getObjectId(rawPeer);
        expect(peerIdentity).not.toBeNull();
        expect(trackStore.value?.tracks.filter((track) => track.parentId === 'drums')).toHaveLength(15);
        expect(before.filter((track) => track.parentId === 'drums')).toHaveLength(16);
        expect(before.slice(1).map((track) => [track.id, track.name, track.kind, track.outputId])).toEqual(
            [...children, peer].map((track) => [track.id, track.name, 'midi', 'drums'])
        );
        expect(before[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        const expected = snapshotTracks();
        await selectToasterFactoryKit('toaster', '909-punchy');
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const afterPeer = raw?.find((track) => track.id === peer.id);
        expect.soft(raw).toEqual(expected);
        expect.soft(afterPeer && getObjectId(afterPeer)).toBe(peerIdentity);
        expect.soft(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect
            .soft(raw?.slice(1).map((track) => [track.id, track.name, track.kind, track.outputId]))
            .toEqual([...children, peer].map((track) => [track.id, track.name, 'midi', 'drums']));
        expect.soft(undoHistoryStore.value?.past ?? []).toEqual([]);
    });
    it('refuses an incomplete kit selection when a peer completes the cohort at commit', async () => {
        const { source, children } = seed808('incomplete');
        const pad = source.pads[15];
        if (!pad) {
            throw new Error('Missing pad');
        }
        const peer = {
            ...createTrack({
                id: 'toaster-pad-track-0000000f',
                name: pad.name,
                kind: 'midi',
                withoutDefaultDevice: true,
            }),
            parentId: 'drums',
            outputId: 'drums',
        };
        let peerIdentity: string | null = null;
        race.beforeCommit = () => {
            mutateCrdtDoc<{ tracks: TrackStoreState }>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks.tracks.push(peer);
                },
            });
            const inserted = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find(
                (track) => track.id === peer.id
            );
            if (!inserted) {
                throw new Error('Missing inserted peer');
            }
            peerIdentity = getObjectId(inserted);
        };
        await selectToasterFactoryKit('toaster', '909-punchy');
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const actualPeer = raw?.find((track) => track.id === peer.id);
        expect.soft(peerIdentity).toBeTruthy();
        expect.soft(actualPeer && getObjectId(actualPeer)).toBe(peerIdentity);
        expect.soft(actualPeer).toMatchObject(peer);
        expect.soft(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect
            .soft(raw?.slice(1).map((track) => [track.id, track.name, track.outputId]))
            .toEqual([...children, peer].map((track) => [track.id, track.name, 'drums']));
        expect.soft(undoHistoryStore.value?.past ?? []).toEqual([]);
    });

    it('refuses when an incomplete cohort becomes complete during selection', async () => {
        const { source, children } = seed808('incomplete');
        const pad = source.pads[15];
        if (!pad) {
            throw new Error('Missing pad');
        }
        const peer = {
            ...createTrack({
                id: 'toaster-pad-track-0000000f',
                name: pad.name,
                kind: 'midi',
                withoutDefaultDevice: true,
            }),
            parentId: 'drums',
            outputId: 'drums',
        };
        const selection = selectToasterFactoryKit('toaster', '909-punchy');
        mutateCrdtDoc<{ tracks: TrackStoreState }>({
            id: 'root',
            changeFn: (document) => {
                document.tracks.tracks.push(peer);
            },
        });
        const inserted = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks.find(
            (track) => track.id === peer.id
        );
        if (!inserted) {
            throw new Error('Missing inserted peer');
        }
        const peerIdentity = getObjectId(inserted);
        await selection;
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const actualPeer = raw?.find((track) => track.id === peer.id);
        expect.soft(actualPeer && getObjectId(actualPeer)).toBe(peerIdentity);
        expect.soft(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect
            .soft(raw?.slice(1).map((track) => [track.id, track.name, track.outputId]))
            .toEqual([...children, peer].map((track) => [track.id, track.name, 'drums']));
        expect.soft(undoHistoryStore.value?.past ?? []).toEqual([]);
    });

    it('refuses grouped undo after a projected extra child settles', async () => {
        const { children } = seed808();
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing kit');
        }
        await selectToasterFactoryKit('toaster', '909-punchy');
        const state = trackStore.value;
        if (!state) {
            throw new Error('Missing tracks');
        }
        const peer = {
            ...createTrack({ id: 'peer-extra', name: 'Peer', kind: 'midi', withoutDefaultDevice: true }),
            parentId: 'drums',
            outputId: 'drums',
        };
        trackStore.set({ ...state, tracks: [...state.tracks, peer] });
        flushAutomergeStorageWrites();
        const before = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const expected = snapshotTracks();
        const beforePeer = before?.find((track) => track.id === peer.id);
        if (!beforePeer) {
            throw new Error('Missing peer');
        }
        const peerIdentity = getObjectId(beforePeer);
        expect(before?.map((track) => track.id)).toEqual(trackStore.value?.tracks.map((track) => track.id));
        expect(before?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(children.map((child) => before?.find((track) => track.id === child.id)?.name)).toEqual(
            target.pads.map((pad) => pad.name)
        );
        const history = undoHistoryStore.value?.past.length;
        await undo();
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const afterPeer = raw?.find((track) => track.id === peer.id);
        expect.soft(raw).toEqual(expected);
        expect.soft(afterPeer && getObjectId(afterPeer)).toBe(peerIdentity);
        expect.soft(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect.soft(undoHistoryStore.value?.past.length).toBe(history);
    });

    it('undoes an incomplete kit selection after its topology becomes complete but refuses a redo that needs unrecorded renames', async () => {
        const { source } = seed808('incomplete');
        const target = getToasterPresetKit('909-punchy');
        const pad = source.pads[15];
        if (!target || !pad) {
            throw new Error('Missing kit');
        }
        await selectToasterFactoryKit('toaster', '909-punchy');
        const state = trackStore.value;
        if (!state) {
            throw new Error('Missing tracks');
        }
        const peer = {
            ...createTrack({
                id: 'toaster-pad-track-0000000f',
                name: pad.name,
                kind: 'midi',
                withoutDefaultDevice: true,
            }),
            parentId: 'drums',
            outputId: 'drums',
        };
        trackStore.set({ ...state, tracks: [...state.tracks, peer] });
        flushAutomergeStorageWrites();
        const read = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const sourceNames = source.pads.map((sourcePad) => sourcePad.name);
        const rawBeforeUndo = read();
        if (!rawBeforeUndo) {
            throw new Error('Missing raw tracks');
        }
        const peerBeforeUndo = rawBeforeUndo.find((track) => track.id === peer.id);
        if (!peerBeforeUndo) {
            throw new Error('Missing peer');
        }
        const peerIdentity = getObjectId(peerBeforeUndo);
        const identities = rawBeforeUndo.map((track) => getObjectId(track));
        expect(rawBeforeUndo[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(rawBeforeUndo.filter((track) => track.parentId === 'drums')).toHaveLength(16);
        expect(rawBeforeUndo.filter((track) => track.parentId === 'drums').map((track) => track.name)).toEqual(
            sourceNames
        );
        const expectedIdsAndOutputs = rawBeforeUndo.map((track) => [track.id, track.outputId]);
        const undoResult = await undo();
        expect(undoResult.headConsumed).toBe(true);
        expect(read()?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect(
            read()
                ?.filter((track) => track.parentId === 'drums')
                .map((track) => track.name)
        ).toEqual(sourceNames);
        expect(read()?.map((track) => [track.id, track.outputId])).toEqual(expectedIdsAndOutputs);
        expect(read()?.map((track) => getObjectId(track))).toEqual(identities);
        const peerAfterUndo = read()?.find((track) => track.id === peer.id);
        expect(peerAfterUndo).toMatchObject(peer);
        expect(peerAfterUndo && getObjectId(peerAfterUndo)).toBe(peerIdentity);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        const rawBeforeRedo = read();
        await redo();
        expect(read()).toEqual(rawBeforeRedo);
        expect(read()?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect(
            read()
                ?.filter((track) => track.parentId === 'drums')
                .map((track) => track.name)
        ).toEqual(sourceNames);
        expect(read()?.map((track) => [track.id, track.outputId])).toEqual(expectedIdsAndOutputs);
        expect(read()?.map((track) => getObjectId(track))).toEqual(identities);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
    });

    it('refuses undo when an incomplete kit selection gains a target-named pad with no recorded renames', async () => {
        const { source } = seed808('incomplete');
        const target = getToasterPresetKit('909-punchy');
        const targetName = target?.pads[15]?.name;
        if (!target || targetName === undefined) {
            throw new Error('Missing kit');
        }
        expect(source.pads[15]?.name).not.toBe(targetName);
        await selectToasterFactoryKit('toaster', '909-punchy');
        const state = trackStore.value;
        if (!state) {
            throw new Error('Missing tracks');
        }
        const peer = {
            ...createTrack({
                id: 'toaster-pad-track-0000000f',
                name: targetName,
                kind: 'midi',
                withoutDefaultDevice: true,
            }),
            parentId: 'drums',
            outputId: 'drums',
        };
        trackStore.set({ ...state, tracks: [...state.tracks, peer] });
        flushAutomergeStorageWrites();
        const read = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const before = read();
        if (!before) {
            throw new Error('Missing raw tracks');
        }
        expect(before).toEqual(trackStore.value?.tracks);
        const expected = snapshotTracks();
        const identities = before.map((track) => getObjectId(track));
        const managed = before.filter((track) => track.parentId === 'drums');
        expect(managed).toHaveLength(16);
        expect(managed.map((track) => track.name)).toEqual(
            source.pads.map((pad, index) => (index === 15 ? targetName : pad.name))
        );
        expect(before[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        const historyBefore = {
            past: undoHistoryStore.value?.past.length ?? 0,
            future: undoHistoryStore.value?.future.length ?? 0,
        };
        expect(historyBefore.past).toBeGreaterThan(0);

        const undoResult = await undo();
        expect(undoResult.headConsumed).toBe(false);
        const raw = read();
        expect(raw).toEqual(expected);
        expect(raw?.map((track) => getObjectId(track))).toEqual(identities);
        expect(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(raw?.filter((track) => track.parentId === 'drums').map((track) => track.name)).toEqual(
            managed.map((track) => track.name)
        );
        expect(trackStore.value?.tracks).toEqual(raw);
        expect(undoHistoryStore.value?.past.length).toBe(historyBefore.past);
        expect(undoHistoryStore.value?.future.length).toBe(historyBefore.future);
    });

    it('refuses grouped undo after a renamed pad is moved and replaced to keep sixteen managed children', async () => {
        const { source, children } = seed808();
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing kit');
        }
        await selectToasterFactoryKit('toaster', '909-punchy');
        const renamedIndex = source.pads.findIndex((pad, index) => pad.name !== target.pads[index]?.name);
        const movedChild = children[renamedIndex];
        const movedName = target.pads[renamedIndex]?.name;
        const replacementName = source.pads[renamedIndex]?.name;
        if (!movedChild || movedName === undefined || replacementName === undefined) {
            throw new Error('Missing renamed pad');
        }
        const state = trackStore.value;
        if (!state) {
            throw new Error('Missing tracks');
        }
        const foreign = createTrack({
            id: 'foreign-parent',
            name: 'Foreign',
            kind: 'midi',
            withoutDefaultDevice: true,
        });
        const replacement = {
            ...createTrack({
                id: 'toaster-pad-track-000000ee',
                name: replacementName,
                kind: 'midi',
                withoutDefaultDevice: true,
            }),
            parentId: 'drums',
            outputId: 'drums',
        };
        trackStore.set({
            ...state,
            tracks: [
                ...state.tracks.map((track) =>
                    track.id === movedChild.id ? { ...track, parentId: foreign.id, outputId: foreign.id } : track
                ),
                foreign,
                replacement,
            ],
        });
        flushAutomergeStorageWrites();
        const read = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const before = read();
        if (!before) {
            throw new Error('Missing raw tracks');
        }
        expect(before).toEqual(trackStore.value?.tracks);
        const managed = before.filter((track) => track.parentId === 'drums');
        expect(managed).toHaveLength(16);
        expect(
            managed.every(
                (track) => isToasterPadTrackId(track.id) && track.kind === 'midi' && track.outputId === 'drums'
            )
        ).toBe(true);
        const moved = before.find((track) => track.id === movedChild.id);
        expect(moved).toMatchObject({
            parentId: 'foreign-parent',
            outputId: 'foreign-parent',
            name: movedName,
        });
        expect(before[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        const identities = before.map((track) => getObjectId(track));
        const expected = snapshotTracks();
        const historyBefore = {
            past: undoHistoryStore.value?.past.length ?? 0,
            future: undoHistoryStore.value?.future.length ?? 0,
        };
        expect(historyBefore.past).toBeGreaterThan(0);
        const result = await undo();
        expect(result.headConsumed).toBe(false);
        const raw = read();
        expect(raw).toEqual(expected);
        expect(raw?.map((track) => getObjectId(track))).toEqual(identities);
        expect(raw?.find((track) => track.id === movedChild.id)).toMatchObject({
            parentId: 'foreign-parent',
            outputId: 'foreign-parent',
            name: movedName,
        });
        expect(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(undoHistoryStore.value?.past.length).toBe(historyBefore.past);
        expect(undoHistoryStore.value?.future.length).toBe(historyBefore.future);
    });

    it('refuses grouped undo after two renamed pads settle in a different order', async () => {
        const { source, children } = seed808();
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing kit');
        }
        await selectToasterFactoryKit('toaster', '909-punchy');
        const swapped = [14, 15] as const;
        for (const index of swapped) {
            expect(source.pads[index]?.name).not.toBe(target.pads[index]?.name);
        }
        const state = trackStore.value;
        if (!state) {
            throw new Error('Missing tracks');
        }
        const firstId = children[swapped[0]]?.id;
        const secondId = children[swapped[1]]?.id;
        const firstIndex = state.tracks.findIndex((track) => track.id === firstId);
        const secondIndex = state.tracks.findIndex((track) => track.id === secondId);
        const first = state.tracks[firstIndex];
        const second = state.tracks[secondIndex];
        if (!first || !second || !firstId || !secondId) {
            throw new Error('Missing renamed children');
        }
        const tracks = [...state.tracks];
        tracks[firstIndex] = second;
        tracks[secondIndex] = first;
        trackStore.set({ ...state, tracks });
        flushAutomergeStorageWrites();
        const read = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const before = read();
        if (!before) {
            throw new Error('Missing raw tracks');
        }
        expect(before).toEqual(trackStore.value?.tracks);
        const managed = before.filter((track) => track.parentId === 'drums');
        expect(managed).toHaveLength(16);
        expect(managed.map((track) => track.id)).toContain(secondId);
        expect(managed.findIndex((track) => track.id === firstId)).toBeGreaterThan(
            managed.findIndex((track) => track.id === secondId)
        );
        expect(managed[swapped[0]]?.name).toBe(target.pads[swapped[1]]?.name);
        expect(managed[swapped[1]]?.name).toBe(target.pads[swapped[0]]?.name);
        expect(before[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        const identities = before.map((track) => getObjectId(track));
        const expected = snapshotTracks();
        const historyBefore = {
            past: undoHistoryStore.value?.past.length ?? 0,
            future: undoHistoryStore.value?.future.length ?? 0,
        };
        expect(historyBefore.past).toBeGreaterThan(0);
        const result = await undo();
        expect(result.headConsumed).toBe(false);
        expect(read()).toEqual(expected);
        expect(read()?.map((track) => getObjectId(track))).toEqual(identities);
        expect(read()?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(undoHistoryStore.value?.past.length).toBe(historyBefore.past);
        expect(undoHistoryStore.value?.future.length).toBe(historyBefore.future);
    });
    it('refuses grouped undo after all renamed pad tracks settle under another parent', async () => {
        const { source, children } = seed808();
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing target kit');
        }
        await selectToasterFactoryKit('toaster', '909-punchy');
        const renamedIds = children.flatMap((child, index) =>
            source.pads[index]?.name !== target.pads[index]?.name ? [child.id] : []
        );
        expect(renamedIds.length).toBeGreaterThan(0);
        const state = trackStore.value;
        if (!state) {
            throw new Error('Missing track state');
        }
        const foreign = createTrack({
            id: 'foreign-parent',
            name: 'Foreign',
            kind: 'midi',
            withoutDefaultDevice: true,
        });
        trackStore.set({
            ...state,
            tracks: [
                ...state.tracks.map((track) => {
                    if (renamedIds.includes(track.id)) {
                        return { ...track, parentId: foreign.id, outputId: foreign.id, gain: 0.31 };
                    }
                    return track;
                }),
                foreign,
            ],
        });
        flushAutomergeStorageWrites();
        const before = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        if (!before) {
            throw new Error('Missing raw tracks');
        }
        expect(before).toEqual(trackStore.value?.tracks);
        expect(before[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        const moved = before.filter((track) => renamedIds.includes(track.id));
        expect(moved.map((track) => [track.parentId, track.outputId, track.gain])).toEqual(
            renamedIds.map(() => [foreign.id, foreign.id, 0.31])
        );
        const identities = moved.map((track) => getObjectId(track));
        const expected = snapshotTracks();
        const history = undoHistoryStore.value?.past.length;
        expect(history).toBeGreaterThan(0);
        await undo();
        const raw = getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect.soft(raw).toEqual(expected);
        expect
            .soft(raw?.filter((track) => renamedIds.includes(track.id)).map((track) => getObjectId(track)))
            .toEqual(identities);
        expect.soft(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect.soft(undoHistoryStore.value?.past.length).toBe(history);
    });

    it('replays a kit change grouped with an unrelated generated-track rename', async () => {
        const { source } = seed808('incomplete');
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing target kit');
        }
        const state = trackStore.value;
        if (!state) {
            throw new Error('Missing track state');
        }
        const foreign = createTrack({
            id: 'foreign-parent',
            name: 'Foreign',
            kind: 'midi',
            withoutDefaultDevice: true,
        });
        const child = {
            ...createTrack({
                id: 'toaster-pad-track-ffffffff',
                name: 'Foreign pad',
                kind: 'midi',
                withoutDefaultDevice: true,
            }),
            parentId: foreign.id,
            outputId: foreign.id,
        };
        trackStore.set({ ...state, tracks: [...state.tracks, foreign, child] });
        flushAutomergeStorageWrites();
        const result = await executeAppActionBatch(
            [
                {
                    type: 'setToasterFactoryKit',
                    payload: {
                        trackId: 'drums',
                        deviceId: 'toaster',
                        deviceIds: ['toaster'],
                        label: 'Load Rye 909',
                        before: toToasterKitState(source),
                        after: toToasterKitState(target),
                    },
                },
                {
                    type: 'renameTrack',
                    payload: { trackId: child.id, expectedName: 'Foreign pad', name: 'Foreign renamed' },
                },
            ],
            { groupId: 'unrelated-pad-rename', source: 'manual' }
        );
        expect(result).toMatchObject({ status: 'committed' });
        const read = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        expect(read()?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(read()?.find((track) => track.id === child.id)?.name).toBe('Foreign renamed');
        await undo();
        expect(read()?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(source));
        expect(read()?.find((track) => track.id === child.id)?.name).toBe('Foreign pad');
        await redo();
        expect(read()?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        expect(read()?.find((track) => track.id === child.id)?.name).toBe('Foreign renamed');
    });

    it('changes the kit without rewriting non-generated pad tracks', async () => {
        const { children } = seed808('non-generated');
        const target = getToasterPresetKit('909-punchy');
        if (!target) {
            throw new Error('Missing kit');
        }
        const read = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
        const before = read();
        if (!before) {
            throw new Error('Missing raw tracks');
        }
        const managedBefore = before.filter((track) => track.parentId === 'drums');
        expect(managedBefore).toHaveLength(16);
        expect(managedBefore.every((track) => !isToasterPadTrackId(track.id))).toBe(true);
        expect(managedBefore.map((track) => [track.id, track.name, track.outputId])).toEqual(
            children.map((track) => [track.id, track.name, 'drums'])
        );
        const childrenSnapshot = snapshotTracks().filter((track) => track.parentId === 'drums');
        const childIdentities = managedBefore.map((track) => getObjectId(track));
        await selectToasterFactoryKit('toaster', '909-punchy');
        const raw = read();
        expect(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
        const managedAfter = raw?.filter((track) => track.parentId === 'drums') ?? [];
        expect(managedAfter).toEqual(childrenSnapshot);
        expect(managedAfter.map((track) => getObjectId(track))).toEqual(childIdentities);
        const historyEntries = Array.from(undoHistoryStore.value?.past ?? []);
        const futureEntries = undoHistoryStore.value?.future;
        if (futureEntries !== undefined) {
            historyEntries.push(...futureEntries);
        }
        expect(historyEntries.length).toBeGreaterThan(0);
        for (const entry of historyEntries) {
            expect(entry.label).not.toContain('Rename track');
            expect(entry.groupLabel ?? '').not.toContain('Rename track');
            if (entry.kind !== 'action') {
                continue;
            }
            expect(entry.action.type).not.toBe('renameTrack');
            expect(entry.inverseAction?.type).not.toBe('renameTrack');
            expect(entry.redoAction?.type).not.toBe('renameTrack');
        }
        expect(historyEntries.some((entry) => entry.kind === 'action' && entry.action.type === 'renameTrack')).toBe(
            false
        );
    });

    it.each(['wrong-kind', 'misrouted'] as const)(
        'changes the kit without rewriting generated pad children when one child is %s',
        async (scenario) => {
            const { children } = seed808(scenario);
            const target = getToasterPresetKit('909-punchy');
            if (!target) {
                throw new Error('Missing kit');
            }
            const read = () => getCrdtDoc<{ tracks: TrackStoreState }>('root')?.tracks.tracks;
            const before = read();
            if (!before) {
                throw new Error('Missing raw tracks');
            }
            const managedBefore = before.filter((track) => track.parentId === 'drums');
            expect(managedBefore).toHaveLength(16);
            expect(managedBefore.every((track) => isToasterPadTrackId(track.id))).toBe(true);
            const exceptional = managedBefore[5];
            let expectedExceptional = { kind: 'midi', outputId: 'master', nonMidiCount: 0, nonDrumCount: 1 };
            if (scenario === 'wrong-kind') {
                expectedExceptional = { kind: 'audio', outputId: 'drums', nonMidiCount: 1, nonDrumCount: 0 };
            }
            expect(exceptional?.kind).toBe(expectedExceptional.kind);
            expect(managedBefore.filter((track) => track.kind !== 'midi')).toHaveLength(
                expectedExceptional.nonMidiCount
            );
            expect(exceptional?.outputId).toBe(expectedExceptional.outputId);
            expect(managedBefore.filter((track) => track.outputId !== 'drums')).toHaveLength(
                expectedExceptional.nonDrumCount
            );
            const childrenSnapshot = snapshotTracks().filter((track) => track.parentId === 'drums');
            const childIdentities = managedBefore.map((track) => getObjectId(track));

            await selectToasterFactoryKit('toaster', '909-punchy');
            const raw = read();
            expect(raw?.[0]?.devices[0]?.deviceState).toEqual(toToasterKitState(target));
            const managedAfter = raw?.filter((track) => track.parentId === 'drums') ?? [];
            expect(managedAfter).toEqual(childrenSnapshot);
            expect(managedAfter.map((track) => getObjectId(track))).toEqual(childIdentities);
            expect(managedAfter.map((track) => [track.id, track.name, track.kind, track.outputId])).toEqual(
                children.map((track) => [track.id, track.name, track.kind, track.outputId])
            );
            const historyEntries = Array.from(undoHistoryStore.value?.past ?? []);
            const futureEntries = undoHistoryStore.value?.future;
            if (futureEntries !== undefined) {
                historyEntries.push(...futureEntries);
            }
            expect(historyEntries.length).toBeGreaterThan(0);
            for (const entry of historyEntries) {
                if (entry.kind !== 'action') {
                    continue;
                }
                expect(entry.action.type).not.toBe('renameTrack');
                expect(entry.inverseAction?.type).not.toBe('renameTrack');
                expect(entry.redoAction?.type).not.toBe('renameTrack');
            }
        }
    );
});
