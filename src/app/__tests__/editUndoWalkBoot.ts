import { vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultTimelineEditingState,
    gainEnvelopeStore,
    markerStore,
    takeLaneStore,
    timelineEditingStore,
    trackStore,
    warpStateStore,
} from '#/modules/Arrangement/stores';
import {
    createTrack,
    getAutomationParameterRange,
    getAutomationParameterUnavailableReason,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink, createAudioEngine } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { setAutomationParameterRangeResolver } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore } from '#/modules/Command/stores';
import {
    productionBriefAdmissionPort,
    reconcileSessionUndoForProject,
    registerProductionCommandHandlers,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import { actionHistoryStore, agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    agentProjectInspectionPort,
    captureDurableDocumentWitness,
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    mutateCrdtDoc,
    projectCrdtToStores,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { productionBriefActionBatchAdmission } from '#/modules/Project/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { captureAgentProjectInspectionState } from '../captureCommandBatchPreflightState';
import { configureAudioEngineRuntime } from '../configureAudioEngineRuntime';
import { getProductionCommandHandlerMaps } from '../getProductionCommandHandlerMaps';
import { initInputMonitoringProjectAccess } from '../initInputMonitoringProjectAccess';
import { eventBus } from '../registerDependencies';
import { registerProjectSlotProjections } from '../registerProjectSlotProjections';

let bootCount = 0;
let walkProjectId = '';

/**
 * The identity `prepareExternalProjectDocument` demands of a reopened document. Every boot gets its own
 * id, so the session undo mirror one walk leaves in sessionStorage is never hydrated into the next.
 */
export function readWalkProjectId(): string {
    return walkProjectId;
}

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

let stopProjection: () => void = () => undefined;

export function readRoot(): Record<string, unknown> {
    const document = getCrdtDoc<Record<string, unknown>>('root');
    if (!document) {
        throw new Error('Expected the production project root');
    }
    return document;
}

/** The correlation a delta carries, or a neutral one at the engine's revision for a snapshot that has none. */
function readCorrelation(delta: unknown, revision: number): { appRevision: number; projectRevision: string } {
    if (typeof delta === 'object' && delta !== null && 'correlation' in delta) {
        const claimed = delta.correlation;
        if (
            typeof claimed === 'object' &&
            claimed !== null &&
            'appRevision' in claimed &&
            typeof claimed.appRevision === 'number' &&
            'projectRevision' in claimed &&
            typeof claimed.projectRevision === 'string'
        ) {
            return { appRevision: claimed.appRevision, projectRevision: claimed.projectRevision };
        }
    }
    return { appRevision: revision, projectRevision: '' };
}

/**
 * The real engine over a mock AudioContext. The walk checks durable project state, not the live Web
 * Audio graph, and no runtime-graph reconciler runs here to keep live strips in step with the
 * document, so every strip delta would be refused ("Live source strip does not match ..."). Both
 * delta entry points therefore accept without touching the graph; strip creation, send and device
 * wiring still run through the engine's other methods.
 */
function createWalkAudioEngine(): ReturnType<typeof createAudioEngine> {
    const engine = createAudioEngine();
    const accept = (delta: unknown) => {
        const revision = engine.getRuntimeGraphRevision();
        return Object.freeze({
            acceptance: 'accepted' as const,
            application: 'applied' as const,
            correlation: readCorrelation(delta, revision),
            runtimeRevision: revision,
        });
    };
    engine.applyRuntimeGraphDelta = accept;
    engine.initializeTrackStripFromSnapshot = accept;
    return engine;
}

/** The full production handler maps: the walk drives the registry the shipped app registers. */
function registerWalkHandlers(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => false }));
}

function seedEmptyStores(): void {
    transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 0 });
    tempoMapStore.set({ changes: [] });
    macroStore.set({ macros: [], recording: false, currentRecording: [] });
    takeLaneStore.set({ lanes: [] });
    warpStateStore.set({ states: {} });
    automationStore.set({ lanes: [] });
    midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    actionHistoryStore.set({ entries: [] });
    gainEnvelopeStore.set({ envelopes: {} });
    timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: false });
}

/** A worklet node that answers its init message, so a strip finishes building without an audio thread. */
class ReadyWorkletNode {
    connectedTo: AudioNode[] = [];
    parameters = new Map<string, AudioParam>();
    numberOfInputs = 1;
    port = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        postMessage: vi.fn((message: { type?: string }) => {
            if (message.type === 'init') {
                queueMicrotask(() =>
                    this.port.onmessage?.(new MessageEvent('message', { data: { type: 'ready', latency: 0 } }))
                );
            }
        }),
        close: vi.fn(),
    };
    connect = vi.fn((destination: AudioNode) => {
        this.connectedTo.push(destination);
        return destination;
    });
    disconnect = vi.fn(() => {
        this.connectedTo = [];
    });
    constructor(
        public context: BaseAudioContext,
        public name: string
    ) {}
}

function stubAudioGlobals(): void {
    const context = createMockAudioContext();
    vi.stubGlobal(
        'AudioContext',
        class {
            constructor() {
                return context;
            }
        }
    );
    vi.stubGlobal('AudioWorkletNode', ReadyWorkletNode);
    vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.resolve(new Response(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))))
    );
}

/** Boots the production write path over an empty project that holds only the master track. */
export function bootWalkProject(): void {
    bootWalkProjectWithAudioEngine(createWalkAudioEngine);
}

export function bootWalkProjectWithAudioEngine(createEngine: typeof createAudioEngine): void {
    Container.clear();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('edit/undo property walk');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    fillCommandRegisteredPorts();
    // The real engine over a mock AudioContext: device and send edits reconcile their strips on it.
    stubAudioGlobals();
    // A fresh engine per boot: the shared default engine keeps the strips of earlier walks, and a
    // replay with the same track ids would then meet a stale live strip.
    fillAudioEngineToken(createEngine());
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    configureAudioEngineRuntime();
    initInputMonitoringProjectAccess();
    setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
    setArrangementEventBus(eventBus);
    setNotificationEventBus(createEventBus<NotificationEvents>());
    setActionHistoryMetadataPort({
        record: recordActionHistoryEntry,
        recordBatch: recordActionHistoryEntries,
        markReverted: markActionHistoryEntryReverted,
        clear: clearActionHistory,
    });
    agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
    productionBriefAdmissionPort.setGuard(productionBriefActionBatchAdmission.capture);
    seedEmptyStores();
    const master = createTrack({
        id: 'master',
        initialAlternativeId: 'master-alternative',
        name: 'Master',
        kind: 'master',
    });
    trackStore.set({ tracks: [master], selectedTrackId: master.id, ghostClips: [] });
    markerStore.set({ markers: [], sections: [] });
    bootCount += 1;
    walkProjectId = `edit-undo-property-walk-project-${bootCount}`;
    mutateCrdtDoc<Record<string, unknown>>({
        id: 'root',
        changeFn: (document) => {
            document.projectMeta = { projectId: walkProjectId };
        },
    });
    flushAutomergeStorageWrites();
    registerWalkHandlers();
    reconcileSessionUndoForProject({ projectId: walkProjectId, captureWitness: captureDurableDocumentWitness });
    stopProjection = setupProjectionBridge();
    // The boot writes projectMeta straight into the document, so it must be loaded the way a project open does.
    reprojectFromDocument();
}

export function teardownWalkProject(): void {
    stopProjection();
    stopProjection = () => undefined;
    clearHandlerRegistry();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    Container.clear();
}

/** Re-projects the document into the stores the way a project load does. */
export function reprojectFromDocument(): void {
    flushAutomergeStorageWrites();
    projectCrdtToStores({ resetProjections: true });
}

/**
 * A non-load re-projection: it keeps declared runtime fields (selection, transport) and must leave every
 * durable field equal to the document.
 */
export function reprojectKeepingRuntimeState(): void {
    flushAutomergeStorageWrites();
    projectCrdtToStores();
}

export function stopWalkProjection(): void {
    stopProjection();
    stopProjection = () => undefined;
}

export function startWalkProjection(): void {
    stopProjection();
    stopProjection = setupProjectionBridge();
}

export function pendingWriteCount(): number {
    return countPendingAutomergeStorageWrites();
}

export function readRepairState(): unknown {
    return agentProjectRepairStateStore.value;
}
