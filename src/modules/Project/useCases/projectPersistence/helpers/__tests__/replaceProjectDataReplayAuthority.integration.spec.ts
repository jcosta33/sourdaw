import { clone } from '@automerge/automerge';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const audioRuntime = vi.hoisted(() => ({
    importCachedAudioBuffers: vi.fn<
        (...args: unknown[]) => Promise<{ persist: () => Promise<boolean>; publish: () => number } | null>
    >(() => Promise.resolve({ persist: () => Promise.resolve(true), publish: () => 0 })),
    prepareCachedAudioBuffersFromIdb: vi.fn<
        (...args: unknown[]) => Promise<{ cancel: () => void; publish: () => number } | null>
    >(() => Promise.resolve({ cancel: () => undefined, publish: () => 0 })),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    clearRuntimeCachedAudioBuffers: vi.fn(() => Promise.resolve()),
    getAudioContext: vi.fn(() => ({})),
    importCachedAudioBuffers: audioRuntime.importCachedAudioBuffers,
    prepareCachedAudioBuffersFromIdb: audioRuntime.prepareCachedAudioBuffersFromIdb,
    resetAudioGraph: vi.fn(),
    setMasterGainValue: vi.fn(),
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    settleProjectSwitchPluginTeardown: vi.fn(),
    unloadPlugin: vi.fn(() => Promise.resolve()),
    unloadPluginsBeforeProjectSwitch: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    stopPlayback: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { markerStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    getActionReplayStatus,
    reconcileSessionUndoForProject,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    revertAction,
    setActionHistoryMetadataPort,
    stampSessionUndoWitness,
    syncActionReplayMetadata,
    undo,
} from '#/modules/Command/useCases';
import { actionHistoryStore, agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureDurableDocumentWitness,
    clearActionHistory,
    compactProject,
    createCrdtDoc,
    getCrdtDoc,
    loadCrdtProject,
    markActionHistoryEntryReverted,
    persistCrdtProject,
    projectCrdtToStores,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
    sessionUndoWitnessStampPort,
    subscribeToPublishedActionHistory,
} from '#/modules/CrdtDocument/useCases';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';

import { deriveDeterministicProjectId, type ProjectData } from '../../../../models/ProjectData';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { projectStore } from '../../../../stores/projectStore';
import { applyImportedProjectData } from '../../fileIO/applyImportedProjectData';
import { buildProjectData } from '../../fileIO/buildProjectData';
import { newProject } from '../../newProject';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { installMultiDatabaseIndexedDb } from '../../saveProject/__tests__/multiDatabaseIndexedDb';
import { replaceProjectData } from '../replaceProjectData';
import { runProjectLoadTransaction } from '../runProjectLoadTransaction';
import { stopActiveAutoSave } from '../stopActiveAutoSave';

const MARKER_ID = 'marker-seeded';

function deferred<Value>(): {
    promise: Promise<Value>;
    resolve: (value: Value) => void;
} {
    let resolveDeferred!: (value: Value) => void;
    const promise = new Promise<Value>((resolve) => {
        resolveDeferred = resolve;
    });
    return { promise, resolve: resolveDeferred };
}

async function clearPersistedCrdtBundle(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('sourdaw-crdt-docs', 3);
        request.onsuccess = () => {
            const database = request.result;
            if (!database.objectStoreNames.contains('documents')) {
                resolve();
                return;
            }
            const tx = database.transaction('documents', 'readwrite');
            tx.objectStore('documents').clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error ?? new Error('Failed to clear CRDT documents store'));
            tx.onabort = () => reject(tx.error ?? new Error('Aborted clearing CRDT documents store'));
        };
        request.onerror = () => reject(request.error ?? new Error('Failed to open sourdaw-crdt-docs'));
    });
}

async function seedProjectWithUndoableMarker(): Promise<{ entryId: string; incomingData: ProjectData }> {
    expect(await newProject('Project A')).toBe(true);
    await executeAppAction({
        type: 'addMarker',
        payload: { markerId: MARKER_ID, beat: 4, name: 'Seeded Marker', color: '#aa0000' },
    });
    flushAutomergeStorageWrites();

    const entry = actionHistoryStore.value?.entries.at(-1);
    if (!entry) {
        throw new Error('Expected seeded action history entry');
    }
    expect(getActionReplayStatus(entry.id)).toEqual({ status: 'ready' });
    expect(markerStore.value?.markers).toEqual([expect.objectContaining({ id: MARKER_ID, name: 'Seeded Marker' })]);

    const built = await buildProjectData();
    if (!built) {
        throw new Error('Expected built Project A snapshot');
    }

    const incomingData: ProjectData = {
        ...structuredClone(built.data),
        meta: {
            ...structuredClone(built.data.meta),
            projectId: deriveDeterministicProjectId('incoming-project'),
            name: 'Incoming Project',
            createdAt: 2_000_000_000_000,
            updatedAt: 2_000_000_000_000,
        },
        arrangement: { tracks: [] },
        arrangements: undefined,
        activeArrangementId: undefined,
        markers: [],
        tempoMap: { changes: [] },
        audioBuffers: undefined,
    };

    return { entryId: entry.id, incomingData };
}

function expectSeededMarkerReverted(entryId: string): void {
    expect(markerStore.value?.markers ?? []).toEqual([]);
    const doc = getCrdtDoc<{ markers?: { markers?: Array<{ id?: string }> } }>('root');
    expect(doc?.markers?.markers ?? []).toEqual([]);
    const historyEntry = actionHistoryStore.value?.entries.find((item) => item.id === entryId);
    expect(historyEntry?.reverted).toBe(true);
}

describe('replaceProjectData replay authority integration', () => {
    let unsubscribeActionHistory: (() => void) | null = null;

    beforeAll(() => {
        installMultiDatabaseIndexedDb();
        registerProjectSlotProjections();
    });

    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        Container.clear();
        fillAudioEngineToken();
        localStorage.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('replay authority bootstrap');
        registerCrdtStorageRuntime();
        registerProjectLifecycle();
        registerSupportingServicePorts();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            recordBatch: recordActionHistoryEntries,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        unsubscribeActionHistory = subscribeToPublishedActionHistory({
            onHistory: syncActionReplayMetadata,
            onRootReplaced: resetActionReplayAuthority,
        });
        clearUndoHistory();
        resetActionReplayAuthority();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        projectOriginalMediaPort.configure({
            capture: () => Promise.resolve({ media: new Map(), unavailable: [] }),
            restore: async () => undefined,
            activate: async () => undefined,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        audioRuntime.importCachedAudioBuffers.mockReset();
        audioRuntime.importCachedAudioBuffers.mockImplementation(() =>
            Promise.resolve({ persist: () => Promise.resolve(true), publish: () => 0 })
        );
        audioRuntime.prepareCachedAudioBuffersFromIdb.mockReset();
        audioRuntime.prepareCachedAudioBuffersFromIdb.mockImplementation(() =>
            Promise.resolve({ cancel: () => undefined, publish: () => 0 })
        );
        agentProjectRepairStateStore.set(null);
    });

    afterEach(() => {
        unsubscribeActionHistory?.();
        unsubscribeActionHistory = null;
        stopActiveAutoSave();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        agentProjectRepairStateStore.set(null);
    });

    afterAll(() => {
        vi.unstubAllGlobals();
    });

    it('duplicates an imported legacy linked clip through durable session Undo and Redo', async () => {
        const sessionKey = 'sourdaw-undo-session';
        const trackId = 'legacy-midi-track';
        const copyId = 'legacy-copy';
        sessionStorage.removeItem(sessionKey);
        sessionUndoWitnessStampPort.setProvider(stampSessionUndoWitness);

        try {
            expect(await newProject('Legacy fixture')).toBe(true);
            await executeAppAction({
                type: 'addTrack',
                payload: { id: trackId, name: 'MIDI', kind: 'midi', select: false },
            });
            const built = await buildProjectData();
            const track = built?.data.arrangement.tracks.find((item) => item.id === trackId);
            if (!built || !track) {
                throw new Error('Expected the MIDI track in the project snapshot');
            }

            type ProjectClip = ProjectData['arrangement']['tracks'][number]['clips'][number];
            const clip = (id: string, startBeat: number): ProjectClip => ({
                id,
                trackId,
                name: id,
                type: 'midi',
                startBeat,
                endBeat: startBeat + 4,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#123456',
                locked: false,
                muted: false,
            });
            const parent = clip('legacy-parent', 0);
            const instance = {
                ...clip('legacy-instance', 4),
                parentClipId: parent.id,
                overrides: { notes: true, gain: false },
            };
            const sibling = clip('legacy-sibling', 8);
            const originals = [parent, instance, sibling];
            const notesByClipId = Object.fromEntries(
                originals.map((item, index) => [
                    item.id,
                    [{ id: `legacy-note-${index}`, pitch: 60 + index, startBeat: 0, duration: 1, velocity: 90 }],
                ])
            );
            const legacy: ProjectData = {
                ...built.data,
                version: 1,
                arrangements: undefined,
                activeArrangementId: undefined,
                arrangement: { tracks: [{ ...track, clips: originals }] },
                midi: { notesByClipId, ccByClipId: {}, pitchBendByClipId: {} },
            };
            expect(await applyImportedProjectData({ data: legacy })).toBe(true);
            clearHandlerRegistry();
            registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
            clearUndoHistory();
            const projectId = projectStore.value?.projectId;
            reconcileSessionUndoForProject({ projectId, captureWitness: captureDurableDocumentWitness });

            const importedClips = trackStore.value?.tracks.find((item) => item.id === trackId)?.clips;
            const importedNotes = midiStore.value?.notesByClipId;
            const importedInstance = importedClips?.find((item) => item.id === instance.id);
            const importedSibling = importedClips?.find((item) => item.id === sibling.id);
            if (!importedClips || !importedNotes || !importedInstance || !importedSibling) {
                throw new Error('Expected the imported clips and notes');
            }
            expect(importedClips.map((item) => item.id)).toEqual(originals.map((item) => item.id));
            expect(importedInstance).toMatchObject({
                parentClipId: parent.id,
                overrides: { notes: true, gain: false },
            });
            expect(Object.hasOwn(importedSibling, 'parentClipId')).toBe(false);
            expect(Object.hasOwn(importedSibling, 'overrides')).toBe(false);
            expect(originals.map((item) => importedNotes[item.id]?.map(({ id, pitch }) => ({ id, pitch })))).toEqual([
                [{ id: 'legacy-note-0', pitch: 60 }],
                [{ id: 'legacy-note-1', pitch: 61 }],
                [{ id: 'legacy-note-2', pitch: 62 }],
            ]);
            const originalClips = structuredClone(importedClips);
            const originalNotes = structuredClone(importedNotes);
            const originalNoteIds = Object.values(originalNotes)
                .flat()
                .map((note) => note.id);
            const sourceNotes = importedNotes[instance.id];
            const parentNotes = importedNotes[parent.id];
            if (!sourceNotes || !parentNotes) {
                throw new Error('Expected source and parent notes');
            }
            const withoutIds = (notes: typeof sourceNotes) => notes.map(({ id: _id, ...note }) => note);
            expect(withoutIds(sourceNotes)).not.toEqual(withoutIds(parentNotes));

            const readState = () => {
                flushAutomergeStorageWrites();
                const raw = getCrdtDoc<{ tracks: { tracks: Track[] }; midi: MidiStoreState }>('root');
                const projectedClips = trackStore.value?.tracks.find((item) => item.id === trackId)?.clips;
                const rawClips = raw?.tracks.tracks.find((item) => item.id === trackId)?.clips;
                const projectedNotes = midiStore.value?.notesByClipId;
                return { raw, rawClips, projectedClips, projectedNotes };
            };

            const expectCopy = (): string | undefined => {
                const { raw, rawClips, projectedClips, projectedNotes } = readState();
                const copy = projectedClips?.find((item) => item.id === copyId);
                const copyNotes = projectedNotes?.[copyId];
                if (!copy || !copyNotes) {
                    throw new Error('Expected the independent duplicate and its notes');
                }
                expect(projectedClips?.filter((item) => item.id !== copyId)).toEqual(originalClips);
                expect(rawClips).toEqual(projectedClips);
                expect(projectedNotes).toEqual({ ...originalNotes, [copyId]: copyNotes });
                expect(raw?.midi.notesByClipId).toEqual({ ...originalNotes, [copyId]: copyNotes });
                expect(Object.hasOwn(copy, 'parentClipId')).toBe(false);
                expect(Object.hasOwn(copy, 'overrides')).toBe(false);
                expect(withoutIds(copyNotes)).toEqual(withoutIds(sourceNotes));
                expect(withoutIds(copyNotes)).not.toEqual(withoutIds(parentNotes));
                expect(copyNotes).toHaveLength(1);
                const noteId = copyNotes[0]?.id;
                expect(noteId).toBeTruthy();
                expect(originalNoteIds).not.toContain(noteId);
                return noteId;
            };

            await executeAppAction({ type: 'duplicateClip', payload: { clipId: instance.id, targetClipId: copyId } });
            const firstNoteId = expectCopy();
            const liveEntry = undoHistoryStore.value?.past[0];
            expect(liveEntry).toMatchObject({ action: { type: 'duplicateClip' } });
            await persistCrdtProject();
            const witness = captureDurableDocumentWitness();
            const savedMirror = sessionStorage.getItem(sessionKey);
            if (savedMirror === null) {
                throw new Error('Expected the persisted session mirror');
            }
            const mirror: unknown = JSON.parse(savedMirror);
            expect(mirror).toMatchObject({
                projectId,
                witness,
                past: [{ action: { type: 'duplicateClip' } }],
            });
            removeCrdtDoc('root');
            createCrdtDoc('root');
            await expect(loadCrdtProject()).resolves.toBe(true);
            projectCrdtToStores({ resetProjections: true });
            expect(captureDurableDocumentWitness()).toBe(witness);
            clearHandlerRegistry();
            registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
            expect(projectStore.value?.projectId).toBe(projectId);
            reconcileSessionUndoForProject({
                projectId: projectStore.value?.projectId,
                captureWitness: captureDurableDocumentWitness,
            });
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.past[0]).not.toBe(liveEntry);
            expect(undoHistoryStore.value?.past[0]).toMatchObject({ action: { type: 'duplicateClip' } });
            expect(expectCopy()).toBe(firstNoteId);

            await undo();
            const undone = readState();
            expect(undone.projectedClips).toEqual(originalClips);
            expect(undone.rawClips).toEqual(originalClips);
            expect(undone.projectedNotes).toEqual(originalNotes);
            expect(undone.raw?.midi.notesByClipId).toEqual(originalNotes);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            await redo();
            expectCopy();
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.future).toHaveLength(0);
        } finally {
            sessionUndoWitnessStampPort.setProvider(() => undefined);
            sessionStorage.removeItem(sessionKey);
        }
    });

    it('preserves replay authority when shouldProceed becomes false after prepare during collaboration leave', async () => {
        const { entryId, incomingData } = await seedProjectWithUndoableMarker();
        let shouldProceed = true;
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => {
                shouldProceed = false;
                return Promise.resolve();
            },
        });

        const result = await replaceProjectData({
            context: 'applyImportedProjectData',
            data: incomingData,
            shouldProceed: () => shouldProceed,
            transaction: runProjectLoadTransaction(),
        });

        expect(result).toEqual({ status: 'aborted' });
        expect(getActionReplayStatus(entryId)).toEqual({ status: 'ready' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'executed' });
        flushAutomergeStorageWrites();
        expectSeededMarkerReverted(entryId);
    });

    it('preserves replay authority when shouldProceed becomes false after prepare during buffer import', async () => {
        const { entryId, incomingData } = await seedProjectWithUndoableMarker();
        let shouldProceed = true;
        const gate = deferred<{ persist: () => Promise<boolean>; publish: () => number } | null>();
        audioRuntime.importCachedAudioBuffers.mockReturnValueOnce(gate.promise);

        const replacing = replaceProjectData({
            context: 'applyImportedProjectData',
            data: incomingData,
            shouldProceed: () => shouldProceed,
            transaction: runProjectLoadTransaction(),
        });
        await vi.waitFor(() => expect(audioRuntime.importCachedAudioBuffers).toHaveBeenCalledOnce());
        shouldProceed = false;
        gate.resolve({ persist: () => Promise.resolve(true), publish: () => 0 });

        await expect(replacing).resolves.toEqual({ status: 'aborted' });
        expect(getActionReplayStatus(entryId)).toEqual({ status: 'ready' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'executed' });
        flushAutomergeStorageWrites();
        expectSeededMarkerReverted(entryId);
    });

    it('preserves replay authority when embedded buffer import returns null', async () => {
        const { entryId, incomingData } = await seedProjectWithUndoableMarker();
        audioRuntime.importCachedAudioBuffers.mockResolvedValueOnce(null);

        const result = await replaceProjectData({
            context: 'applyImportedProjectData',
            data: incomingData,
            transaction: runProjectLoadTransaction(),
        });

        expect(result).toEqual({ status: 'aborted' });
        expect(getActionReplayStatus(entryId)).toEqual({ status: 'ready' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'executed' });
        flushAutomergeStorageWrites();
        expectSeededMarkerReverted(entryId);
    });

    it('preserves replay authority when embedded buffer import throws', async () => {
        const { entryId, incomingData } = await seedProjectWithUndoableMarker();
        audioRuntime.importCachedAudioBuffers.mockRejectedValueOnce(new Error('embedded decode failed'));

        const result = await replaceProjectData({
            context: 'applyImportedProjectData',
            data: incomingData,
            transaction: runProjectLoadTransaction(),
        });

        expect(result).toEqual({ status: 'aborted' });
        expect(getActionReplayStatus(entryId)).toEqual({ status: 'ready' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'executed' });
        flushAutomergeStorageWrites();
        expectSeededMarkerReverted(entryId);
    });

    it('preserves replay authority when stored buffer import returns null', async () => {
        const { entryId, incomingData } = await seedProjectWithUndoableMarker();
        audioRuntime.prepareCachedAudioBuffersFromIdb.mockResolvedValueOnce(null);

        const result = await replaceProjectData({
            context: 'applyImportedProjectData',
            data: incomingData,
            transaction: runProjectLoadTransaction(),
        });

        expect(result).toEqual({ status: 'aborted' });
        expect(getActionReplayStatus(entryId)).toEqual({ status: 'ready' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'executed' });
        flushAutomergeStorageWrites();
        expectSeededMarkerReverted(entryId);
    });

    it('preserves replay authority when stored buffer import throws', async () => {
        const { entryId, incomingData } = await seedProjectWithUndoableMarker();
        audioRuntime.prepareCachedAudioBuffersFromIdb.mockRejectedValueOnce(new Error('idb read failed'));

        const result = await replaceProjectData({
            context: 'applyImportedProjectData',
            data: incomingData,
            transaction: runProjectLoadTransaction(),
        });

        expect(result).toEqual({ status: 'aborted' });
        expect(getActionReplayStatus(entryId)).toEqual({ status: 'ready' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'executed' });
        flushAutomergeStorageWrites();
        expectSeededMarkerReverted(entryId);
    });

    it('preserves replay authority when a prepared transaction is overtaken by another aborting transaction', async () => {
        const { entryId, incomingData } = await seedProjectWithUndoableMarker();
        const firstGate = deferred<{ persist: () => Promise<boolean>; publish: () => number } | null>();
        audioRuntime.importCachedAudioBuffers.mockReturnValueOnce(firstGate.promise);

        const first = replaceProjectData({
            context: 'applyImportedProjectData',
            data: incomingData,
            transaction: runProjectLoadTransaction(),
        });
        await vi.waitFor(() => expect(audioRuntime.importCachedAudioBuffers).toHaveBeenCalledTimes(1));

        let overtakingShouldProceed = true;
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => {
                overtakingShouldProceed = false;
                return Promise.resolve();
            },
        });
        const overtaking = replaceProjectData({
            context: 'applyImportedProjectData',
            data: incomingData,
            shouldProceed: () => overtakingShouldProceed,
            transaction: runProjectLoadTransaction(),
        });

        await expect(overtaking).resolves.toEqual({ status: 'aborted' });
        firstGate.resolve({ persist: () => Promise.resolve(true), publish: () => 0 });
        await expect(first).resolves.toEqual({ status: 'aborted' });

        expect(getActionReplayStatus(entryId)).toEqual({ status: 'ready' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'executed' });
        flushAutomergeStorageWrites();
        expectSeededMarkerReverted(entryId);
    });

    it('forfeits replay authority once replaceProjectData commits', async () => {
        const { entryId, incomingData } = await seedProjectWithUndoableMarker();

        const result = await replaceProjectData({
            context: 'applyImportedProjectData',
            data: incomingData,
            transaction: runProjectLoadTransaction(),
        });

        expect(result.status).toBe('committed');
        expect(projectStore.value).toMatchObject({ projectId: incomingData.meta.projectId, name: 'Incoming Project' });
        expect(getActionReplayStatus(entryId)).toEqual({ status: 'unavailable' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'unavailable' });
    });

    it('forfeits replay authority when createCrdtDoc installs a same-content clone of the root', async () => {
        const { entryId } = await seedProjectWithUndoableMarker();
        const rootDoc = getCrdtDoc('root');
        if (!rootDoc) {
            throw new Error('Expected active CRDT root');
        }

        createCrdtDoc('root', clone(rootDoc));

        expect(actionHistoryStore.value?.entries.some((entry) => entry.id === entryId)).toBe(true);
        expect(getActionReplayStatus(entryId)).toEqual({ status: 'unavailable' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'unavailable' });
    });

    it('forfeits replay authority when replaceCrdtDoc installs a same-content clone of the root', async () => {
        const { entryId } = await seedProjectWithUndoableMarker();
        const rootDoc = getCrdtDoc('root');
        if (!rootDoc) {
            throw new Error('Expected active CRDT root');
        }

        replaceCrdtDoc({ id: 'root', doc: clone(rootDoc) });

        expect(actionHistoryStore.value?.entries.some((entry) => entry.id === entryId)).toBe(true);
        expect(getActionReplayStatus(entryId)).toEqual({ status: 'unavailable' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'unavailable' });
    });

    it('forfeits replay authority when loadCrdtProject installs the same persisted bundle', async () => {
        const { entryId } = await seedProjectWithUndoableMarker();
        await compactProject();

        await expect(loadCrdtProject()).resolves.toBe(true);

        expect(actionHistoryStore.value?.entries.some((entry) => entry.id === entryId)).toBe(true);
        expect(getActionReplayStatus(entryId)).toEqual({ status: 'unavailable' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'unavailable' });
    });

    it('preserves replay authority when loadCrdtProject aborts after shouldCommit turns false', async () => {
        const { entryId } = await seedProjectWithUndoableMarker();
        await compactProject();

        let checks = 0;
        const loaded = await loadCrdtProject({
            shouldCommit: () => {
                checks += 1;
                return checks === 1;
            },
        });

        expect(loaded).toBe(false);
        expect(getActionReplayStatus(entryId)).toEqual({ status: 'ready' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'executed' });
        flushAutomergeStorageWrites();
        expectSeededMarkerReverted(entryId);
    });

    it('preserves replay authority when loadCrdtProject finds no persisted bundle', async () => {
        const { entryId } = await seedProjectWithUndoableMarker();
        await clearPersistedCrdtBundle();

        await expect(loadCrdtProject()).resolves.toBe(false);

        expect(getActionReplayStatus(entryId)).toEqual({ status: 'ready' });
        await expect(revertAction(entryId)).resolves.toEqual({ status: 'executed' });
        flushAutomergeStorageWrites();
        expectSeededMarkerReverted(entryId);
    });
});
