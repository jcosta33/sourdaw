import { change, clone, merge } from '@automerge/automerge';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import {
    adjustmentLayerStore,
    defaultGainEnvelopeStoreState,
    defaultMarkerStoreState,
    defaultVcaGroupState,
    defaultWarpStateStoreState,
    gainEnvelopeStore,
    markerStore,
    vcaGroupStore,
    warpStateStore,
} from '#/modules/Arrangement/stores';
import { setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, commandBatchIdempotencyStore, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority } from '#/modules/Command/useCases';
import { midiLearnStore } from '#/modules/ControlSurface/stores';
import {
    clearActionHistory,
    compactProject,
    createCrdtDoc,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    mutateCrdtDoc,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { cvGateStore, defaultCvGateState } from '#/modules/CvGate/stores';
import { defaultKneadState, kneadStore } from '#/modules/Knead/stores';
import { chordTrackStore, defaultChordTrackState, defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { clapAuxReturnStore, defaultSidechainStoreState, sidechainStore } from '#/modules/Routing/stores';
import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { getWorkspaceHandlers } from '#/modules/WorkspaceShell/useCases';
import { setActiveYeastDevice, yeastStore } from '#/modules/Yeast/stores';

import { createProjectId } from '../../../../models/ProjectData';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { arrangementStore } from '../../../../stores/arrangementStore';
import { defaultProjectStoreState, projectStore } from '../../../../stores/projectStore';
import { buildProjectData } from '../../fileIO/buildProjectData';
import { runProjectLoadTransaction } from '../../helpers/runProjectLoadTransaction';
import { savedProjectWitness } from '../../helpers/savedProjectWitness';
import { stopActiveAutoSave } from '../../helpers/stopActiveAutoSave';
import { loadProject } from '../../loadProject';
import { newProject } from '../../newProject';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { initProjectDirtyTracking } from '../initProjectDirtyTracking';
import { saveProject } from '../saveProject';

import { installMultiDatabaseIndexedDb } from './multiDatabaseIndexedDb';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        clearRuntimeCachedAudioBuffers: vi.fn(async () => undefined),
        ensureAudioEngineInitialized: vi.fn(async () => undefined),
        ensureCachedAudioBuffersDurable: vi.fn(async () => ({
            status: 'durable' as const,
            isCurrent: () => true,
            release: vi.fn(),
        })),
        getAudioContext: vi.fn(() => ({ createBuffer: vi.fn() })),
        prepareCachedAudioBuffersFromIdb: vi.fn(async () => ({
            cancel: vi.fn(),
            publish: vi.fn(),
        })),
        resetAudioGraph: vi.fn(),
        setMasterGainValue: vi.fn(),
        setPanLawValue: vi.fn(),
    };
});

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    unloadPlugin: vi.fn(async () => undefined),
    unloadPluginsBeforeProjectSwitch: vi.fn(async () => undefined),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    stopPlayback: vi.fn(async () => undefined),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('../captureExternalPluginStates', () => ({
    captureExternalPluginStates: vi.fn(async () => ({ rejectedPlugins: [] })),
}));

describe('CRDT root dirty tracking integration', () => {
    let dispose: (() => void) | undefined;
    let stopProjectionBridge: (() => void) | undefined;

    beforeAll(() => {
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        installMultiDatabaseIndexedDb();
        Container.clear();
        fillAudioEngineToken();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        fillActionDispatchRegisteredPorts();
        registerProjectSlotProjections();
        registerProjectLifecycle();
        registerSupportingServicePorts();
        installNativePreparationWorker();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        projectOriginalMediaPort.configure({
            capture: async () => ({ media: new Map(), unavailable: [] }),
            restore: async () => undefined,
            activate: async () => undefined,
        });
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: async () => undefined,
        });
        clearHandlerRegistry();
        registerHandlerMap({ saveProject: getWorkspaceHandlers().saveProject });
    });

    afterAll(async () => {
        await settleNativePreparationWorkers();
        clearHandlerRegistry();
        Container.clear();
        vi.unstubAllGlobals();
    });

    function markClean(): void {
        const current = projectStore.value;
        if (!current) {
            throw new Error('Expected active projectStore state');
        }
        projectStore.set({ ...current, dirty: false, loading: false, initialized: true });
        flushAutomergeStorageWrites();
    }

    beforeEach(() => {
        stopActiveAutoSave();
        stopProjectionBridge?.();
        stopProjectionBridge = undefined;
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('crdt root dirty tracking integration');
        removeCrdtDoc(DOC_PREFIX_ROOT);
        removeCrdtDoc('branch_1');
        createCrdtDoc(DOC_PREFIX_ROOT);
        registerCrdtStorageRuntime();

        const projectId = createProjectId();
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            projectId,
            name: 'Root Dirty Tracking Test',
            loading: false,
            initialized: true,
            dirty: false,
        });
        midiStore.set(structuredClone(defaultMidiStoreState));
        automationStore.set({ lanes: [] });
        modulationStore.set({ modulators: [] });
        markerStore.set(structuredClone(defaultMarkerStoreState));
        chordTrackStore.set(structuredClone(defaultChordTrackState));
        timeSignatureMapStore.set({ changes: [] });
        adjustmentLayerStore.set({ layers: [] });
        gainEnvelopeStore.set(structuredClone(defaultGainEnvelopeStoreState));
        vcaGroupStore.set(structuredClone(defaultVcaGroupState));
        warpStateStore.set(structuredClone(defaultWarpStateStoreState));
        sidechainStore.set(structuredClone(defaultSidechainStoreState));
        clapAuxReturnStore.set({ routesByBusId: {} });
        setActiveYeastDevice('yeast-1');
        yeastStore.set({ processors: [], uiLevel: 1 });
        kneadStore.set(structuredClone(defaultKneadState));
        cvGateStore.set(structuredClone(defaultCvGateState));
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: false,
            learningTarget: null,
        });
        transportStore.set(structuredClone(defaultTransportState));
        flushAutomergeStorageWrites();

        stopProjectionBridge = setupProjectionBridge();
        dispose = initProjectDirtyTracking();
        markClean();
        expect(projectStore.value?.dirty).toBe(false);
    });

    afterEach(() => {
        stopActiveAutoSave();
        dispose?.();
        dispose = undefined;
        stopProjectionBridge?.();
        stopProjectionBridge = undefined;
        clearUndoHistory();
        resetActionReplayAuthority();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        removeCrdtDoc('branch_1');
        removeCrdtDoc(DOC_PREFIX_ROOT);
    });

    it('marks the project dirty when any project-truth root slot changes', () => {
        midiStore.set({
            ...defaultMidiStoreState,
            notesByClipId: {
                'clip-1': [{ id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
            },
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        automationStore.set({
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 'track-1',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    points: [{ beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 1,
                },
            ],
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        modulationStore.set({
            modulators: [
                {
                    id: 'mod-1',
                    name: 'LFO 1',
                    trackId: 'track-1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: false, phase: 0, depth: 0.5 },
                    mappings: [],
                    enabled: true,
                },
            ],
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        markerStore.set({
            markers: [{ id: 'marker-1', beat: 4, name: 'Chorus', color: '#ff0000' }],
            sections: [],
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        chordTrackStore.set({
            enabled: true,
            events: [{ id: 'chord-1', beat: 0, root: 0, quality: 'major', duration: 4 }],
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-1', beat: 4, numerator: 3, denominator: 4 }],
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        adjustmentLayerStore.set({
            layers: [
                {
                    id: 'adj-1',
                    name: 'Bus Glue',
                    effectType: 'compressor',
                    parameters: [{ name: 'ratio', value: 4, min: 1, max: 20, unit: ':1' }],
                    affectedTrackIds: [],
                    insertionIndex: 0,
                    regions: [],
                    enabled: true,
                    mix: 1,
                    color: '#00ff00',
                },
            ],
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        gainEnvelopeStore.set({
            envelopes: {
                'clip-1': {
                    clipId: 'clip-1',
                    points: [{ id: 'pt-1', beatOffset: 0, gainDb: -3 }],
                    enabled: true,
                },
            },
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        vcaGroupStore.set({
            groups: [{ id: 'vca-1', name: 'Drums VCA', gain: 0.9, muted: false, trackIds: [] }],
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        warpStateStore.set({
            states: {
                'clip-1': {
                    enabled: true,
                    markers: [{ id: 'wm-1', originalBeat: 0, warpedBeat: 0.5, origin: 'user' }],
                    stretchMode: 'repitch',
                    originalTempo: 120,
                },
            },
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        sidechainStore.set({
            routes: [
                {
                    id: 'sc-1',
                    sourceTrackId: 'track-1',
                    targetTrackId: 'track-2',
                    targetDeviceId: 'dev-1',
                    targetParameterId: 'thresh',
                    gain: 1,
                    tap: 'pre-fader',
                },
            ],
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        clapAuxReturnStore.set({
            routesByBusId: {
                'bus-1': {
                    sourceTrackId: 'track-1',
                    deviceId: 'dev-1',
                    pluginId: 'clap:test.synth',
                    direction: 'output',
                    portId: 1,
                    busId: 'bus-1',
                },
            },
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        yeastStore.set({
            processors: [
                {
                    id: 'proc-1',
                    type: 'arpeggiator',
                    name: 'Arpeggiator',
                    bypassed: false,
                    params: { mode: 0, rate_denom: 8 },
                },
            ],
            uiLevel: 1,
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        kneadStore.set({
            ...defaultKneadState,
            clips: {
                'clip-1': {
                    clipId: 'clip-1',
                    blobs: [],
                    retuneSpeedMs: 50,
                    toleranceCents: 20,
                    toleranceTimeMs: 25,
                    humanizePercent: 10,
                    formantPreserve: true,
                },
            },
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        cvGateStore.set({ ...defaultCvGateState, clockDivision: 8 });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'ml-1',
                    channel: 1,
                    cc: 74,
                    targetType: 'trackGain',
                    trackId: 'track-1',
                    minValue: 0,
                    maxValue: 1,
                },
            ],
            isLearning: false,
            learningTarget: null,
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        transportStore.set({ ...defaultTransportState, loopEnd: 16, metronomeEnabled: true, masterGain: 85 });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        mutateCrdtDoc<{ futureFeatureSlot?: { enabled: boolean } }>({
            id: DOC_PREFIX_ROOT,
            localSlots: ['futureFeatureSlot'],
            changeFn: (draft) => {
                draft.futureFeatureSlot = { enabled: true };
            },
        });
        expect(projectStore.value?.dirty).toBe(true);
    });

    it('ignores excluded bookkeeping slots, playback-only transport writes, and non-root documents', () => {
        recordActionHistoryEntry({
            id: 'hist-1',
            timestamp: Date.now(),
            actionKind: 'setTempo',
            source: 'manual',
            label: 'Set tempo',
            reverted: false,
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(false);

        clearActionHistory();
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(false);

        const idempotencyProjectId = projectStore.value!.projectId!;
        const idempotencyHash = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        commandBatchIdempotencyStore.set({
            records: [
                {
                    id: `${idempotencyProjectId}\u0000key-1\u0000${idempotencyHash}`,
                    projectId: idempotencyProjectId,
                    idempotencyKey: 'key-1',
                    contentHash: idempotencyHash,
                    state: 'complete',
                    serializedReceipt: '{}',
                },
            ],
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(false);

        projectStore.set({ ...projectStore.value!, updatedAt: projectStore.value!.updatedAt + 1000 });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(false);

        mutateCrdtDoc<{ projectMeta?: { updatedAt?: number } }>({
            id: DOC_PREFIX_ROOT,
            localSlots: ['projectMeta'],
            changeFn: (draft) => {
                if (draft.projectMeta) {
                    draft.projectMeta.updatedAt = Date.now() + 2000;
                }
            },
        });
        expect(projectStore.value?.dirty).toBe(false);

        transportStore.set({ ...defaultTransportState, isPlaying: true, playheadPosition: 12.5 });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(false);

        transportStore.set({ ...defaultTransportState, isPlaying: false, playheadPosition: 0 });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(false);

        createCrdtDoc('branch_1');
        mutateCrdtDoc<{ markerNote?: string }>({
            id: 'branch_1',
            localSlots: ['markers'],
            changeFn: (draft) => {
                draft.markerNote = 'non-root edit';
            },
        });
        expect(projectStore.value?.dirty).toBe(false);
    });

    it('keeps pressing Play or toggling Overdub local when doc.transport is absent or partial', () => {
        mutateCrdtDoc<{ transport?: Record<string, unknown> }>({
            id: DOC_PREFIX_ROOT,
            changeFn: (draft) => {
                delete draft.transport;
            },
        });
        markClean();
        expect(getCrdtDoc<{ transport?: unknown }>(DOC_PREFIX_ROOT)?.transport).toBeUndefined();

        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 4 });
        flushAutomergeStorageWrites();
        expect(getCrdtDoc<{ transport?: unknown }>(DOC_PREFIX_ROOT)?.transport).toBeUndefined();
        expect(projectStore.value?.dirty).toBe(false);

        transportStore.set({ ...transportStore.value!, overdubEnabled: true });
        flushAutomergeStorageWrites();
        expect(getCrdtDoc<{ transport?: unknown }>(DOC_PREFIX_ROOT)?.transport).toBeUndefined();
        expect(projectStore.value?.dirty).toBe(false);

        mutateCrdtDoc<{ transport?: Record<string, unknown> }>({
            id: DOC_PREFIX_ROOT,
            changeFn: (draft) => {
                draft.transport = { tempo: 120 };
            },
        });
        markClean();

        transportStore.set({
            ...transportStore.value!,
            isPlaying: false,
            playheadPosition: 0,
            overdubEnabled: false,
        });
        flushAutomergeStorageWrites();
        expect(getCrdtDoc<{ transport?: Record<string, unknown> }>(DOC_PREFIX_ROOT)?.transport).toEqual({
            tempo: 120,
        });
        expect(projectStore.value?.dirty).toBe(false);
    });

    it('marks dirty on peer merges into root while ignoring non-root merges', () => {
        const currentRoot = getCrdtDoc<Record<string, unknown>>(DOC_PREFIX_ROOT);
        if (!currentRoot) {
            throw new Error('Expected root CRDT document');
        }
        const peerRoot = change(clone(currentRoot), (draft) => {
            draft.markers = {
                markers: [{ id: 'peer-marker', beat: 8, name: 'Bridge', color: '#0000ff' }],
                sections: [],
            };
        });
        const mergedRoot = merge(clone(currentRoot), peerRoot);
        replaceCrdtDocInLineage({ id: DOC_PREFIX_ROOT, doc: mergedRoot });
        expect(projectStore.value?.dirty).toBe(true);

        markClean();
        createCrdtDoc('branch_1');
        const currentBranch = getCrdtDoc<Record<string, unknown>>('branch_1');
        if (!currentBranch) {
            throw new Error('Expected branch_1 CRDT document');
        }
        const peerBranch = change(clone(currentBranch), (draft) => {
            draft.markers = {
                markers: [{ id: 'branch-marker', beat: 16, name: 'Outro', color: '#ffffff' }],
                sections: [],
            };
        });
        const mergedBranch = merge(clone(currentBranch), peerBranch);
        replaceCrdtDocInLineage({ id: 'branch_1', doc: mergedBranch });
        expect(projectStore.value?.dirty).toBe(false);
    });

    it('preserves browser-only unsaved dirty state across reopened tabs while keeping clean saves clean', async () => {
        localStorage.clear();
        installMultiDatabaseIndexedDb();

        expect(await newProject('Browser Song')).toBe(true);
        expect(await saveProject()).toBe(true);
        const projectId = projectStore.value!.projectId!;
        expect(projectStore.value?.dirty).toBe(false);
        await expect(savedProjectWitness.checkUnsavedChangesAgainstCleanWitness(projectId)).resolves.toBe('clean');

        // Save-metadata-only updates (updatedAt / commandBatchIdempotency) keep the witness clean.
        projectStore.set({ ...projectStore.value!, updatedAt: projectStore.value!.updatedAt + 5000 });
        const saveMetaHash = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        commandBatchIdempotencyStore.set({
            records: [
                {
                    id: `${projectId}\u0000save-meta-key\u0000${saveMetaHash}`,
                    projectId,
                    idempotencyKey: 'save-meta-key',
                    contentHash: saveMetaHash,
                    state: 'complete',
                    serializedReceipt: '{}',
                },
            ],
        });
        flushAutomergeStorageWrites();
        await expect(savedProjectWitness.checkUnsavedChangesAgainstCleanWitness(projectId)).resolves.toBe('clean');
        expect(projectStore.value?.dirty).toBe(false);

        // Edit a project-truth slot and compact CRDT without running Save -> browser reopen must restore dirty: true.
        chordTrackStore.set({
            enabled: true,
            events: [{ id: 'chord-reopen', beat: 0, root: 4, quality: 'minor', duration: 4 }],
        });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.dirty).toBe(true);
        await expect(savedProjectWitness.checkUnsavedChangesAgainstCleanWitness(projectId)).resolves.toBe('dirty');
        await compactProject();
        stopActiveAutoSave();

        projectStore.set({ ...projectStore.value!, dirty: false, loading: true, initialized: false });
        await new Promise((resolve) => requestAnimationFrame(resolve));
        flushAutomergeStorageWrites();

        expect(await loadProject({ transaction: runProjectLoadTransaction() })).toBe(true);
        expect(projectStore.value?.projectId).toBe(projectId);
        expect(projectStore.value?.dirty).toBe(true);

        // Save cleanly and reload -> project reopens clean.
        await expect(saveProject()).resolves.toBe(true);
        expect(projectStore.value?.dirty).toBe(false);
        await compactProject();
        stopActiveAutoSave();

        projectStore.set({ ...projectStore.value!, dirty: false, loading: true, initialized: false });
        await new Promise((resolve) => requestAnimationFrame(resolve));
        flushAutomergeStorageWrites();

        expect(await loadProject({ transaction: runProjectLoadTransaction() })).toBe(true);
        expect(projectStore.value?.projectId).toBe(projectId);
        expect(projectStore.value?.dirty).toBe(false);
    });

    it('keeps clean projects clean across active-arrangement sync while marking durable arrangement edits dirty', async () => {
        localStorage.clear();
        installMultiDatabaseIndexedDb();

        try {
            expect(await newProject('Arrangement Sync Song')).toBe(true);
            flushAutomergeStorageWrites();
            expect(projectStore.value?.dirty).toBe(false);

            createCrdtDoc('branch_sync_check');
            expect(projectStore.value?.dirty).toBe(false);

            const built = await buildProjectData();
            expect(built).not.toBeNull();
            flushAutomergeStorageWrites();
            expect(projectStore.value?.dirty).toBe(false);

            const currentArrangements = arrangementStore.value;
            if (!currentArrangements) {
                throw new Error('Expected arrangementStore state');
            }
            arrangementStore.set({
                ...currentArrangements,
                arrangements: currentArrangements.arrangements.map((entry) => {
                    if (entry.id === currentArrangements.activeArrangementId) {
                        return { ...entry, name: 'Verse Arrangement' };
                    }
                    return entry;
                }),
            });
            flushAutomergeStorageWrites();
            expect(projectStore.value?.dirty).toBe(true);
        } finally {
            stopActiveAutoSave();
            removeCrdtDoc('branch_sync_check');
        }
    });
});
