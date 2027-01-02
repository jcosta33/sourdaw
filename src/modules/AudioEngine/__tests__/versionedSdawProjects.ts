import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

import { captureAgentProjectInspectionState } from '#/app/captureCommandBatchPreflightState';
import { configureAudioEngineRuntime } from '#/app/configureAudioEngineRuntime';
import { configureDeviceRuntimeSink } from '#/app/configureDeviceRuntimeSink';
import { configureOfflineRenderProjections } from '#/app/configureOfflineRenderProjections';
import { initAudioBufferCacheAccess } from '#/app/initAudioBufferCacheAccess';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import {
    adjustmentLayerStore,
    defaultTrackState,
    gainEnvelopeStore,
    markerStore,
    takeLaneStore,
    trackStore,
} from '#/modules/Arrangement/stores';
import { getPluginById, quantiseDeviceParameterValue } from '#/modules/Arrangement/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { setModulationDependencies } from '#/modules/Automation/useCases';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import {
    agentProjectInspectionPort,
    createCrdtDoc,
    prepareExternalProjectDocument,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { setActiveYeastDevice, yeastStore } from '#/modules/Yeast/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import {
    measureAcousticReference,
    type AcousticReferenceMeasurement,
    type AcousticTolerances,
} from '../../../../scripts/listening/bandLoudnessMetrics';
import { readWav } from '../../../../scripts/listening/readWav';
import { type ProjectStructureSnapshot } from '../../../../scripts/listening/versionedSdawContract';
import { audioBufferCache, clearRuntimeAudioBufferCache } from '../stores/audioBufferCache';
import { importWorkletProcessor } from '../testing/importWorkletProcessor';
import { updateDeviceParam } from '../useCases/deviceControls/updateDeviceParam';
import { engineParameterAdmissionRegistry } from '../useCases/engineParameterAdmissionRegistry';
import {
    createNullTestRenderHarness,
    type HarnessContextOptions,
} from '../useCases/offlineRender/__tests__/nullTestRenderHarness';
import { renderOffline } from '../useCases/renderOffline';

import { extractProjectStructureSnapshot } from './versionedSdawSnapshot';

export const VERSIONED_SDAW_RELEASES_DIR = resolve(process.cwd(), 'tests/fixtures/sdaw/releases');

export const DEFAULT_TOLERANCES: AcousticTolerances = {
    integratedLufsDb: 0.25,
    truePeakDb: 0.25,
    perSecondDb: 0.5,
    perBandDb: 0.5,
};

const SHIPPED_WASM_FILES: Readonly<Record<string, string>> = {
    '/wasm/daw-dsp/daw_dsp_bg.wasm': 'public/wasm/daw-dsp/daw_dsp_bg.wasm',
    '/wasm/proof-chamber/proof_chamber_bg.wasm': 'public/wasm/proof-chamber/proof_chamber_bg.wasm',
};

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

class UnavailableWorker {
    constructor() {
        throw new Error('Worker unavailable in versioned .sdaw verification harness');
    }
}

class VersionedAudioBuffer {
    readonly sampleRate: number;
    readonly length: number;
    readonly numberOfChannels: number;
    readonly duration: number;
    private readonly channels: Float32Array[];

    constructor(options: { length: number; numberOfChannels: number; sampleRate: number }) {
        this.sampleRate = options.sampleRate;
        this.length = options.length;
        this.numberOfChannels = options.numberOfChannels;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: options.numberOfChannels }, () => new Float32Array(options.length));
    }

    getChannelData(channel: number): Float32Array {
        const data = this.channels[channel];
        if (!data) {
            throw new RangeError(`Channel ${channel} out of range`);
        }
        return data;
    }

    copyToChannel(source: Float32Array, channelNumber: number, bufferOffset = 0): void {
        this.getChannelData(channelNumber).set(source, bufferOffset);
    }
}

type WorkletPort = {
    onmessage: ((event: MessageEvent) => void) | null;
    postMessage: (msg: unknown) => void;
    close: () => void;
};

type ProcessorConstructor = new (...args: unknown[]) => {
    port: WorkletPort;
    process: (inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>) => boolean;
};

const cachedProcessorConstructors = new Map<string, ProcessorConstructor>();
let processorsImported = false;
let pendingWorkletOptions: AudioWorkletNodeOptions | undefined;
let activeProcessorPort: WorkletPort | undefined;

function clearGlobalLocalStorage(): void {
    const storage: unknown = Reflect.get(globalThis, 'localStorage');
    if (typeof storage === 'object' && storage !== null && 'clear' in storage && typeof storage.clear === 'function') {
        storage.clear();
    }
}

function resolveFetchUrl(input: RequestInfo | URL): string {
    if (typeof input === 'string') {
        return input;
    }
    if (input instanceof URL) {
        return input.pathname;
    }
    return input.url;
}

function patchWorkletPort(port: WorkletPort): void {
    const events = new EventTarget();
    let handler: ((event: MessageEvent) => void) | null = null;
    Object.defineProperties(port, {
        onmessage: {
            configurable: true,
            get: () => (event: MessageEvent) => {
                handler?.(event);
                events.dispatchEvent(new MessageEvent('message', { data: event.data }));
            },
            set: (next: ((event: MessageEvent) => void) | null) => {
                handler = next;
            },
        },
        start: { configurable: true, value: () => {} },
        addEventListener: { configurable: true, value: events.addEventListener.bind(events) },
        removeEventListener: { configurable: true, value: events.removeEventListener.bind(events) },
    });
}

function createWorkletPortPair(): { outer: WorkletPort; inner: WorkletPort } {
    const outer: WorkletPort = {
        onmessage: null,
        postMessage: (message) => inner.onmessage?.({ data: message } as MessageEvent),
        close: () => {},
    };
    const inner: WorkletPort = {
        onmessage: null,
        postMessage: (message) => outer.onmessage?.({ data: message } as MessageEvent),
        close: () => {},
    };
    patchWorkletPort(outer);
    return { outer, inner };
}

type SavedGlobal = {
    key: PropertyKey;
    existed: boolean;
    descriptor: PropertyDescriptor | undefined;
};

function setGlobal(saved: SavedGlobal[], key: PropertyKey, value: unknown): void {
    const existed = Object.hasOwn(globalThis, key);
    saved.push({
        key,
        existed,
        descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
    });
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

function restoreGlobals(saved: SavedGlobal[]): void {
    for (let index = saved.length - 1; index >= 0; index--) {
        const entry = saved[index]!;
        if (!entry.existed) {
            Reflect.deleteProperty(globalThis, entry.key);
        } else if (entry.descriptor) {
            Object.defineProperty(globalThis, entry.key, entry.descriptor);
        }
    }
}

function restoreOptionalGlobal(key: PropertyKey, prev: unknown): void {
    if (prev === undefined) {
        Reflect.deleteProperty(globalThis, key);
    } else {
        Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: prev });
    }
}

async function ensureWorkletProcessorsLoaded(): Promise<void> {
    if (processorsImported) {
        return;
    }
    const prevRegister: unknown = Reflect.get(globalThis, 'registerProcessor');
    const prevAudioWorkletProcessor: unknown = Reflect.get(globalThis, 'AudioWorkletProcessor');
    Object.defineProperty(globalThis, 'AudioWorkletProcessor', {
        configurable: true,
        writable: true,
        value: class {
            readonly port: WorkletPort;
            constructor() {
                if (!activeProcessorPort) {
                    throw new Error('AudioWorkletProcessor constructed outside WrappedAudioWorkletNode');
                }
                this.port = activeProcessorPort;
            }
        },
    });
    Object.defineProperty(globalThis, 'registerProcessor', {
        configurable: true,
        writable: true,
        value: (name: string, ctor: ProcessorConstructor) => {
            cachedProcessorConstructors.set(name, ctor);
        },
    });
    try {
        await importWorkletProcessor('toaster-processor');
        await importWorkletProcessor('knead-processor');
        await importWorkletProcessor('crust-processor');
        await import('../worklets/fermenterProcessor');
        processorsImported = true;
    } finally {
        restoreOptionalGlobal('registerProcessor', prevRegister);
        restoreOptionalGlobal('AudioWorkletProcessor', prevAudioWorkletProcessor);
    }
}

export async function withHarnessEnvironment<TResult>(
    sampleRate: number,
    run: () => Promise<TResult>
): Promise<TResult> {
    await ensureWorkletProcessorsLoaded();
    const harness = createNullTestRenderHarness();
    const saved: SavedGlobal[] = [];
    const mockContext = createMockAudioContext();

    setGlobal(saved, 'indexedDB', new IDBFactory());
    setGlobal(saved, 'IDBKeyRange', IDBKeyRange);
    clearGlobalLocalStorage();
    setGlobal(saved, 'Worker', UnavailableWorker);
    const baseNavigator = typeof navigator !== 'undefined' ? navigator : {};
    setGlobal(saved, 'navigator', { ...baseNavigator, locks: createControlledLockManager().locks });
    setGlobal(
        saved,
        'AudioContext',
        class {
            constructor() {
                return mockContext;
            }
        }
    );
    setGlobal(saved, 'AudioBuffer', VersionedAudioBuffer);
    setGlobal(saved, 'fetch', (input: RequestInfo | URL) => {
        const file = SHIPPED_WASM_FILES[resolveFetchUrl(input)];
        if (!file) {
            return Promise.resolve(new Response(null, { status: 404 }));
        }
        return Promise.resolve(new Response(readFileSync(resolve(process.cwd(), file)), { status: 200 }));
    });

    class ScheduledOfflineAudioContext extends harness.OfflineAudioContext {
        private readonly events = new EventTarget();
        constructor(numberOfChannels: number, length: number, rate: number) {
            const options: HarnessContextOptions = { automation: 'scheduled' };
            super(numberOfChannels, length, rate, options);
        }
        addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
            this.events.addEventListener(type, listener);
        }
        removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
            this.events.removeEventListener(type, listener);
        }
    }
    setGlobal(saved, 'OfflineAudioContext', ScheduledOfflineAudioContext);

    class WrappedAudioWorkletNode {
        static [Symbol.hasInstance](instance: unknown): boolean {
            return instance instanceof harness.AudioWorkletNode;
        }
        constructor(context: unknown, name: string, options?: AudioWorkletNodeOptions) {
            const { outer, inner: processorPort } = createWorkletPortPair();
            pendingWorkletOptions = options;
            activeProcessorPort = processorPort;
            let inner: unknown;
            try {
                inner = new harness.AudioWorkletNode(context, name, options);
            } finally {
                pendingWorkletOptions = undefined;
                activeProcessorPort = undefined;
            }
            const nodeObj = inner as {
                port: WorkletPort;
                connect: (destination: unknown, ...indices: unknown[]) => unknown;
                addEventListener?: (type: string, listener: EventListenerOrEventListenerObject | null) => void;
                removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject | null) => void;
            };
            Object.defineProperty(nodeObj, 'port', { configurable: true, writable: true, value: outer });
            const nodeEvents = new EventTarget();
            nodeObj.addEventListener = nodeEvents.addEventListener.bind(nodeEvents);
            nodeObj.removeEventListener = nodeEvents.removeEventListener.bind(nodeEvents);
            const baseConnect = nodeObj.connect.bind(nodeObj);
            nodeObj.connect = (destination: unknown, ...indices: unknown[]) => {
                const outputIndex = indices[0] ?? 0;
                const inputIndex = indices[1] ?? 0;
                if (
                    name === 'toaster-processor' &&
                    typeof outputIndex === 'number' &&
                    outputIndex > 0 &&
                    inputIndex === 0
                ) {
                    return destination;
                }
                return baseConnect(destination, ...indices);
            };
            return inner as WrappedAudioWorkletNode;
        }
    }

    for (const key of ['currentFrame', 'sampleRate', 'AudioWorkletProcessor', 'registerProcessor'] as const) {
        const existed = Object.hasOwn(globalThis, key);
        saved.push({ key, existed, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) });
    }
    harness.installWorkletGlobals({ sampleRate });
    const realHarnessRegister = Reflect.get(globalThis, 'registerProcessor') as (
        name: string,
        ctor: new () => unknown
    ) => void;
    for (const [name, RealCtor] of cachedProcessorConstructors.entries()) {
        realHarnessRegister(
            name,
            class extends RealCtor {
                constructor() {
                    super(pendingWorkletOptions);
                }
            }
        );
    }
    setGlobal(saved, 'AudioWorkletNode', WrappedAudioWorkletNode);

    try {
        return await run();
    } finally {
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
        clearRuntimeAudioBufferCache();
        resetStoresForBuild();
        removeCrdtDoc('root');
        clearGlobalLocalStorage();
        restoreGlobals(saved);
    }
}

export function bootRuntimePorts(): void {
    setNotificationEventBus(createEventBus<NotificationEvents>());
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('versioned .sdaw verification');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    initAudioBufferCacheAccess();
    registerDeviceEnginePorts();
    configureDeviceRuntimeSink();
    configureOfflineRenderProjections();
    configureAudioEngineRuntime();
    setModulationDependencies({
        resolveAutomationValues: engineParameterAdmissionRegistry.resolveAutomation,
        updateDeviceParam,
        getPluginParamRange: (deviceType, paramId) => {
            const paramDef = getPluginById(deviceType)?.parameters.find((param) => param.id === paramId);
            if (!paramDef) {
                return null;
            }
            return {
                min: paramDef.minValue,
                max: paramDef.maxValue,
                defaultValue: paramDef.defaultValue,
                automatable: paramDef.automatable,
            };
        },
        quantiseValue: quantiseDeviceParameterValue,
    });
    agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
}

export function resetStoresForBuild(): void {
    trackStore.set(defaultTrackState);
    transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 0 });
    tempoMapStore.set({ changes: [] });
    automationStore.set({ lanes: [] });
    modulationStore.set({ modulators: [] });
    takeLaneStore.set({ lanes: [] });
    gainEnvelopeStore.set({ envelopes: {} });
    markerStore.set({ markers: [], sections: [] });
    adjustmentLayerStore.set({ layers: [] });
    sidechainStore.set({ routes: [] });
    midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    setActiveYeastDevice(null);
    yeastStore.set({ processors: [], uiLevel: 1 });
}

export function projectIdForEntry(id: string): string {
    return `sourdaw-versioned-sdaw-${id}`;
}

function loadWavBuffersIntoCache(audioFiles: Record<string, Uint8Array>): void {
    clearRuntimeAudioBufferCache();
    for (const [bufferId, wavBytes] of Object.entries(audioFiles)) {
        const wav = readWav(wavBytes);
        const buffer = new VersionedAudioBuffer({
            length: wav.length,
            numberOfChannels: wav.channels.length,
            sampleRate: wav.sampleRate,
        });
        for (let channel = 0; channel < wav.channels.length; channel++) {
            buffer.copyToChannel(wav.channels[channel]!, channel);
        }
        audioBufferCache.set(bufferId, buffer as unknown as AudioBuffer);
    }
}

export type OpenedSdawProjectResult = {
    structure: ProjectStructureSnapshot;
    sound: AcousticReferenceMeasurement;
    warnings: string[];
};

export async function openVersionedSdawProject(input: {
    projectId: string;
    sdawBytes: Uint8Array;
    audioFiles: Record<string, Uint8Array>;
    renderDurationBeats: number;
    sampleRate: number;
}): Promise<OpenedSdawProjectResult> {
    return withHarnessEnvironment(input.sampleRate, async () => {
        bootRuntimePorts();
        resetStoresForBuild();
        flushAutomergeStorageWrites();

        const prepared = await prepareExternalProjectDocument(input.sdawBytes, input.projectId);
        const committed = await prepared.commit({ isQuietAtSwitch: () => true });
        if (committed.status !== 'replaced') {
            const reason = committed.status === 'refused' ? committed.reason : committed.status;
            throw new Error(`Failed to commit external .sdaw project ${input.projectId}: ${reason}`);
        }
        await committed.finalize();
        projectCrdtToStores({ resetProjections: true });

        loadWavBuffersIntoCache(input.audioFiles);

        const structure = extractProjectStructureSnapshot();
        const warnings: string[] = [];
        const rendered = await renderOffline({
            durationBeats: input.renderDurationBeats,
            sampleRate: input.sampleRate,
            onWarning: (message) => warnings.push(message),
        });

        const channels: Float32Array[] = [];
        for (let channel = 0; channel < rendered.numberOfChannels; channel++) {
            channels.push(rendered.getChannelData(channel));
        }
        const sound = measureAcousticReference(channels, rendered.length, rendered.sampleRate);
        if (sound.integratedLufs === null && sound.truePeakDbtp <= -120) {
            throw new Error(`Rendered audio for project ${input.projectId} is silent.`);
        }
        return { structure, sound, warnings };
    });
}
