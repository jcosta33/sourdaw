import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { configureAudioEngineRuntime } from '#/app/configureAudioEngineRuntime';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { defaultSoloModeState, soloModeStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, hostedPluginProjectIdentity, restoreTrackSnapshot } from '#/modules/Arrangement/useCases';
import {
    configureAudioDeviceRuntimeSink,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { ensureTrackStrips } from '#/modules/Transport/useCases';
import {
    setNotificationEventBus,
    type NotificationEventBus,
    type NotifyPayload,
} from '#/utils/Notification/notificationEventBus';

import { DOC_PREFIX_ROOT } from '../../../models/CrdtDocumentTypes';
import { automergeRepository } from '../../../repositories/automergeRepository';
import { branchStore } from '../../../stores/branchStore';
import { captureProjectRevision } from '../../captureProjectRevision';
import { setupProjectionBridge } from '../../projection/setupProjectionBridge';
import { registerCrdtStorageRuntime } from '../../registerCrdtStorageRuntime';
import { forkProjectBranch } from '../forkProjectBranch';
import { switchBranch } from '../switchBranch';

vi.mock('../../compactProject', () => ({
    compactProject: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../runCrdtPersistenceOperation', () => ({
    runCrdtPersistenceOperation: vi.fn(() => Promise.resolve()),
}));

registerDeviceEnginePorts();
registerKernelPorts();
fillAudioEngineToken();

const audioEngine = readAudioEngine();

type BranchIds = Readonly<{ main: string; other: string }>;

function createEqDevice(id: string, lowGain = 2) {
    return {
        id,
        type: 'builtin-eq',
        name: 'EQ',
        bypassed: false,
        parameterValues: { 'eq-low-gain': lowGain },
    };
}

function createCompressorDevice(id: string, threshold = -18) {
    return {
        id,
        type: 'builtin-compressor',
        name: 'Compressor',
        bypassed: false,
        parameterValues: { 'comp-threshold': threshold },
    };
}

function createDelayDevice(id: string, mix = 0.25) {
    return {
        id,
        type: 'builtin-delay',
        name: 'Delay',
        bypassed: false,
        parameterValues: { 'delay-mix': mix },
    };
}

function installTracks(tracks: Track[]): void {
    restoreTrackSnapshot({ tracks, selectedTrackId: null });
    flushAutomergeStorageWrites();
}

function createRecordingNotificationBus(notifications: NotifyPayload[]): NotificationEventBus {
    return {
        async emit(event, payload) {
            if (event === 'ui.notify') {
                notifications.push(payload as NotifyPayload);
            }
        },
        on() {
            return () => {};
        },
    };
}

function createDeferred<T>() {
    let resolveDeferred!: (value: T) => void;
    let rejectDeferred!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
        resolveDeferred = resolve;
        rejectDeferred = reject;
    });
    return { promise, resolve: resolveDeferred, reject: rejectDeferred };
}

function getBranchIdByName(name: string): string {
    const branch = branchStore.value?.branches.find((candidate) => candidate.name === name);
    if (!branch) {
        throw new Error(`Expected branch "${name}" to exist`);
    }
    return branch.branchId;
}

describe('reconcile runtime Web Audio strips after a branch switch', () => {
    const originalContextProperties = Object.getOwnPropertyDescriptors(audioEngine.context);
    let edges: Map<object, Set<unknown>>;
    let platform: ReturnType<typeof createMockAudioContext>;
    const notifications: NotifyPayload[] = [];
    let unsubscribeProjection: (() => void) | null = null;
    let failBiquadConstruction: Error | null;

    function isConnected(from: AudioNode, to: AudioNode): boolean {
        return edges.get(from)?.has(to) === true;
    }

    function hasSendEdge(sourceId: string, busId: string, preFader: boolean): boolean {
        const source = audioEngine.getTrackStrip(sourceId);
        const bus = audioEngine.getTrackStrip(busId);
        if (!source || !bus) {
            return false;
        }
        const tap = preFader ? source.preFaderSendGate : source.postFaderSendGate;
        const destinations = edges.get(tap);
        if (!destinations) {
            return false;
        }
        for (const sendGain of destinations) {
            if (typeof sendGain !== 'object' || sendGain === null) {
                continue;
            }
            if (edges.get(sendGain)?.has(bus.gainNode)) {
                return true;
            }
            for (const intermediary of edges.get(sendGain) ?? []) {
                if (
                    typeof intermediary === 'object' &&
                    intermediary !== null &&
                    edges.get(intermediary)?.has(bus.gainNode)
                ) {
                    return true;
                }
            }
        }
        return false;
    }

    function seedInitialBranch(): BranchIds {
        branchStore.set({
            branches: [
                {
                    branchId: 'main',
                    name: 'Main',
                    rootDocId: 'root',
                    sourceBranchId: null,
                    createdAt: 1,
                    createdFromHeads: [],
                    note: '',
                },
            ],
            activeBranchId: 'main',
        });
        return { main: 'main', other: '' };
    }

    function assertStripsMatchOrder(trackId: string, expectedDeviceIds: string[]): void {
        const strip = audioEngine.getTrackStrip(trackId);
        expect(strip).toBeDefined();
        expect(strip?.deviceNodes.map((device) => device.deviceId)).toEqual(expectedDeviceIds);
    }

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        vi.clearAllMocks();
        notifications.length = 0;
        failBiquadConstruction = null;
        setNotificationEventBus(createRecordingNotificationBus(notifications));
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureAutomergeStoragePort(null);
        audioEngine.resetGraph();

        const WorkletNode = globalThis.AudioWorkletNode;
        vi.stubGlobal(
            'AudioWorkletNode',
            class extends WorkletNode {
                constructor(...args: ConstructorParameters<typeof WorkletNode>) {
                    super(...args);
                    this.port.close = vi.fn();
                }
            }
        );

        platform = createMockAudioContext();
        edges = new Map();
        for (const factoryName of [
            'createGain',
            'createStereoPanner',
            'createAnalyser',
            'createBiquadFilter',
            'createDynamicsCompressor',
            'createDelay',
        ] as const) {
            const factory = platform[factoryName].getMockImplementation();
            if (!factory) {
                throw new Error(`Missing platform primitive ${factoryName}`);
            }
            Object.defineProperty(audioEngine.context, factoryName, {
                configurable: true,
                value: () => {
                    if (factoryName === 'createBiquadFilter' && failBiquadConstruction) {
                        throw failBiquadConstruction;
                    }
                    const node = factory();
                    const destinations = new Set<unknown>();
                    edges.set(node, destinations);
                    Object.defineProperty(node, 'connect', {
                        value: (target: unknown) => {
                            destinations.add(target);
                            return target;
                        },
                    });
                    Object.defineProperty(node, 'disconnect', {
                        value: (target?: unknown) => {
                            if (target === undefined) {
                                destinations.clear();
                            } else {
                                destinations.delete(target);
                            }
                        },
                    });
                    const parameters: { value: number }[] = [];
                    if ('gain' in node) {
                        parameters.push(node.gain);
                    }
                    if ('pan' in node) {
                        parameters.push(node.pan);
                    }
                    if ('threshold' in node) {
                        parameters.push(node.threshold);
                    }
                    if ('delayTime' in node) {
                        parameters.push(node.delayTime);
                    }
                    for (const parameter of parameters) {
                        for (const method of ['setTargetAtTime', 'setValueAtTime', 'linearRampToValueAtTime']) {
                            Object.defineProperty(parameter, method, {
                                value: (value: number) => {
                                    parameter.value = value;
                                },
                            });
                        }
                    }
                    return node;
                },
            });
        }
        Object.defineProperty(audioEngine.context, 'currentTime', { configurable: true, value: 0 });

        automergeRepository.reset();
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        automergeRepository.createProject('branch switch strip reconciliation test');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        resetAutomergeStorageProjections(DOC_PREFIX_ROOT);
        sidechainStore.set({ routes: [] });
        transportStore.set(defaultTransportState);
        soloModeStore.set({ ...defaultSoloModeState, soloMode: 'sip' });
        flushAutomergeStorageWrites();
        configureAudioEngineRuntime();
        unsubscribeProjection = setupProjectionBridge();
        seedInitialBranch();
    });

    afterEach(() => {
        unsubscribeProjection?.();
        unsubscribeProjection = null;
        audioEngine.resetGraph();
        sidechainStore.set({ routes: [] });
        pluginScanStore.set(defaultPluginScanState);
        configureRuntimeGraphProjectRevisionValidator(null);
        configureRuntimeGraphTopologyValidator(null);
        audioEngine.setUseCaseDeviceCollaborators(null);
        restoreTrackSnapshot({ tracks: [], selectedTrackId: null });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        automergeRepository.reset();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        for (const key of Object.keys(Object.getOwnPropertyDescriptors(audioEngine.context))) {
            const original = originalContextProperties[key];
            if (original) {
                Object.defineProperty(audioEngine.context, key, original);
            } else {
                Reflect.deleteProperty(audioEngine.context, key);
            }
        }
    });

    it('reconciles added, removed, and reordered devices on the same track id immediately on branch switch', async () => {
        const trackA = createTrack({ id: 'lead', name: 'Lead', kind: 'audio', withoutDefaultDevice: true });
        trackA.devices = [createEqDevice('dev-eq', 2), createCompressorDevice('dev-comp', -18)];
        installTracks([trackA]);
        expect(ensureTrackStrips().status).toBe('ready');

        await forkProjectBranch('with-delay');
        const branchAdd = getBranchIdByName('with-delay');
        const trackAdd = createTrack({ id: 'lead', name: 'Lead', kind: 'audio', withoutDefaultDevice: true });
        trackAdd.devices = [
            createEqDevice('dev-eq', 2),
            createCompressorDevice('dev-comp', -18),
            createDelayDevice('dev-delay', 0.35),
        ];
        installTracks([trackAdd]);

        await forkProjectBranch('reordered');
        const branchReorder = getBranchIdByName('reordered');
        const trackReorder = createTrack({ id: 'lead', name: 'Lead', kind: 'audio', withoutDefaultDevice: true });
        trackReorder.devices = [
            createDelayDevice('dev-delay', 0.35),
            createEqDevice('dev-eq', 2),
            createCompressorDevice('dev-comp', -18),
        ];
        installTracks([trackReorder]);

        await forkProjectBranch('removed');
        const branchRemove = getBranchIdByName('removed');
        const trackRemove = createTrack({ id: 'lead', name: 'Lead', kind: 'audio', withoutDefaultDevice: true });
        trackRemove.devices = [createEqDevice('dev-eq', 2)];
        installTracks([trackRemove]);

        // Reconcile the live engine to Main before switching back out.
        await switchBranch('main');
        assertStripsMatchOrder('lead', ['dev-eq', 'dev-comp']);
        expect(ensureTrackStrips().status).toBe('ready');

        // Add device via branch switch (checked BEFORE calling ensureTrackStrips).
        await switchBranch(branchAdd);
        assertStripsMatchOrder('lead', ['dev-eq', 'dev-comp', 'dev-delay']);
        expect(ensureTrackStrips().status).toBe('ready');

        // Reorder devices via branch switch.
        await switchBranch(branchReorder);
        assertStripsMatchOrder('lead', ['dev-delay', 'dev-eq', 'dev-comp']);
        expect(ensureTrackStrips().status).toBe('ready');

        // Remove devices via branch switch.
        await switchBranch(branchRemove);
        assertStripsMatchOrder('lead', ['dev-eq']);
        expect(ensureTrackStrips().status).toBe('ready');
    });

    it('initializes live strips for Play after a fork when the revision lists the branch documents', async () => {
        const track = createTrack({ id: 'lead', name: 'Lead', kind: 'audio', withoutDefaultDevice: true });
        track.devices = [createEqDevice('dev-eq', 2)];
        installTracks([track]);
        expect(ensureTrackStrips().status).toBe('ready');
        const beforeFork = captureProjectRevision();

        await forkProjectBranch('playable-fork');

        // The fork adds its own backing document, so the captured project revision now lists
        // several Automerge documents instead of only the fresh project's root.
        expect(captureProjectRevision()).not.toBe(beforeFork);
        expect(automergeRepository.getDocIds().length).toBeGreaterThan(1);
        expect(getBranchIdByName('playable-fork')).toBe(branchStore.value?.activeBranchId);
        expect(ensureTrackStrips().status).toBe('ready');
    });

    it('reconciles output routes, added/removed buses, and stale sends immediately on branch switch', async () => {
        const busA = createTrack({ id: 'bus-a', name: 'Bus A', kind: 'bus', withoutDefaultDevice: true });
        const sourceA = createTrack({ id: 'source', name: 'Source', kind: 'audio', withoutDefaultDevice: true });
        sourceA.outputId = 'bus-a';
        sourceA.sends = [{ busId: 'bus-a', level: 0.4, preFader: true }];
        installTracks([sourceA, busA]);
        expect(ensureTrackStrips().status).toBe('ready');
        expect(audioEngine.getTrackStrip('source')?.outputId).toBe('bus-a');
        expect(hasSendEdge('source', 'bus-a', true)).toBe(true);

        await forkProjectBranch('branch-b');
        const branchB = getBranchIdByName('branch-b');
        const busB = createTrack({ id: 'bus-b', name: 'Bus B', kind: 'bus', withoutDefaultDevice: true });
        busB.devices = [createEqDevice('bus-b-eq', 3)];
        const sourceB = createTrack({ id: 'source', name: 'Source', kind: 'audio', withoutDefaultDevice: true });
        sourceB.outputId = 'bus-b';
        sourceB.sends = [];
        installTracks([sourceB, busB]);

        await switchBranch('main');
        const mainBusAStrip = audioEngine.getTrackStrip('bus-a')!;
        const mainSourceStrip = audioEngine.getTrackStrip('source')!;
        expect(mainBusAStrip).toBeDefined();
        expect(audioEngine.getTrackStrip('bus-b')).toBeUndefined();
        expect(mainSourceStrip.outputId).toBe('bus-a');
        expect(isConnected(mainSourceStrip.carrierGate, mainBusAStrip.gainNode)).toBe(true);
        expect(hasSendEdge('source', 'bus-a', true)).toBe(true);
        expect(ensureTrackStrips().status).toBe('ready');

        await switchBranch(branchB);
        const branchBBusBStrip = audioEngine.getTrackStrip('bus-b')!;
        const branchBSourceStrip = audioEngine.getTrackStrip('source')!;
        expect(audioEngine.getTrackStrip('bus-a')).toBeUndefined();
        expect(branchBBusBStrip).toBeDefined();
        expect(branchBSourceStrip.outputId).toBe('bus-b');
        expect(isConnected(branchBSourceStrip.carrierGate, branchBBusBStrip.gainNode)).toBe(true);
        expect(isConnected(branchBSourceStrip.carrierGate, mainBusAStrip.gainNode)).toBe(false);
        expect(hasSendEdge('source', 'bus-a', true)).toBe(false);
        expect(ensureTrackStrips().status).toBe('ready');

        // Also verify switching back to master output.
        await forkProjectBranch('branch-master');
        const branchMaster = getBranchIdByName('branch-master');
        const sourceMaster = createTrack({ id: 'source', name: 'Source', kind: 'audio', withoutDefaultDevice: true });
        sourceMaster.outputId = 'master';
        installTracks([sourceMaster, busB]);

        await switchBranch(branchB);
        expect(audioEngine.getTrackStrip('source')?.outputId).toBe('bus-b');

        await switchBranch(branchMaster);
        const masterSourceStrip = audioEngine.getTrackStrip('source')!;
        expect(masterSourceStrip.outputId).toBe('master');
        expect(isConnected(masterSourceStrip.carrierGate, audioEngine.masterGainNode)).toBe(true);
        expect(isConnected(masterSourceStrip.carrierGate, branchBBusBStrip.gainNode)).toBe(false);
        expect(ensureTrackStrips().status).toBe('ready');
    });

    it('disposes and disconnects outgoing strips when the incoming branch is empty', async () => {
        const trackA = createTrack({ id: 'outgoing', name: 'Outgoing', kind: 'audio', withoutDefaultDevice: true });
        trackA.devices = [createEqDevice('out-eq', 4)];
        installTracks([trackA]);
        expect(ensureTrackStrips().status).toBe('ready');
        const outgoingStrip = audioEngine.getTrackStrip('outgoing')!;
        expect(outgoingStrip).toBeDefined();
        expect(isConnected(outgoingStrip.carrierGate, audioEngine.masterGainNode)).toBe(true);

        await forkProjectBranch('empty-b');
        const emptyBranch = getBranchIdByName('empty-b');
        installTracks([]);

        await switchBranch('main');
        expect(audioEngine.getTrackStrip('outgoing')).toBeDefined();

        await switchBranch(emptyBranch);
        expect(audioEngine.getTrackStrip('outgoing')).toBeUndefined();
        expect(isConnected(outgoingStrip.carrierGate, audioEngine.masterGainNode)).toBe(false);
        expect(ensureTrackStrips().status).toBe('ready');
    });

    it('preserves unchanged TrackNode and BuiltinDeviceNode instances while refreshing continuous controls', async () => {
        const unchangedA = createTrack({ id: 'stable', name: 'Stable', kind: 'audio', withoutDefaultDevice: true });
        unchangedA.gain = 0.7;
        unchangedA.pan = -10;
        unchangedA.devices = [createEqDevice('stable-eq', 1)];
        const changedA = createTrack({ id: 'changed', name: 'Changed', kind: 'audio', withoutDefaultDevice: true });
        changedA.devices = [createEqDevice('changed-eq', 0)];
        installTracks([unchangedA, changedA]);
        expect(ensureTrackStrips().status).toBe('ready');

        await forkProjectBranch('partial-change');
        const branchB = getBranchIdByName('partial-change');
        const unchangedB = createTrack({ id: 'stable', name: 'Stable', kind: 'audio', withoutDefaultDevice: true });
        unchangedB.gain = 0.35;
        unchangedB.pan = 25;
        unchangedB.devices = [createEqDevice('stable-eq', 5)];
        const changedB = createTrack({ id: 'changed', name: 'Changed', kind: 'audio', withoutDefaultDevice: true });
        changedB.devices = [createEqDevice('changed-eq', 0), createDelayDevice('changed-delay', 0.4)];
        installTracks([unchangedB, changedB]);

        await switchBranch('main');
        const stableStripBefore = audioEngine.getTrackStrip('stable')!;
        const stableDeviceBefore = stableStripBefore.deviceNodes[0]!;
        expect(stableStripBefore.faderNode.gain.value).toBeCloseTo(0.7, 5);
        expect(stableStripBefore.panNode.pan.value).toBeCloseTo(-0.2, 5);

        await switchBranch(branchB);
        const stableStripAfter = audioEngine.getTrackStrip('stable')!;
        const stableDeviceAfter = stableStripAfter.deviceNodes[0]!;

        expect(stableStripAfter).toBe(stableStripBefore);
        expect(stableDeviceAfter).toBe(stableDeviceBefore);
        expect(stableStripAfter.faderNode.gain.value).toBeCloseTo(0.35, 5);
        expect(stableStripAfter.panNode.pan.value).toBeCloseTo(0.5, 5);
        assertStripsMatchOrder('changed', ['changed-eq', 'changed-delay']);
        expect(ensureTrackStrips().status).toBe('ready');
    });

    it('supersedes an earlier branch reconciliation when a rapid second switch completes before deferred activation settles', async () => {
        hostedPluginProjectIdentity.setProvider(() => 'project-rapid');
        const deferredB = createDeferred<{
            instance_id: unknown;
            plugin_id: unknown;
            parameters: never[];
            latency_ms: number;
            tail_samples: number;
            tail_sequence: number;
            engine_plugin_id: null;
        }>();
        vi.stubGlobal('sourdaw', {
            invoke: (command: string, args: unknown[]) => {
                if (command === 'load_plugin' && args[1] === 'inst-b') {
                    return deferredB.promise;
                }
                return Promise.resolve(undefined);
            },
            listen: () => () => {},
        });

        const trackA = createTrack({ id: 'synth', name: 'Synth', kind: 'audio', withoutDefaultDevice: true });
        trackA.devices = [createEqDevice('dev-a', 0)];
        installTracks([trackA]);
        expect(ensureTrackStrips().status).toBe('ready');

        await forkProjectBranch('branch-b');
        const branchB = getBranchIdByName('branch-b');
        const trackB = createTrack({ id: 'synth', name: 'Synth', kind: 'audio', withoutDefaultDevice: true });
        trackB.devices = [
            {
                id: 'dev-b',
                name: 'Hosted B',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'plugin-b',
                externalInstanceId: 'inst-b',
            },
        ];
        installTracks([trackB]);

        await forkProjectBranch('branch-c');
        const branchC = getBranchIdByName('branch-c');
        const trackC = createTrack({ id: 'synth', name: 'Synth', kind: 'audio', withoutDefaultDevice: true });
        trackC.devices = [createDelayDevice('dev-c', 0.25)];
        installTracks([trackC]);

        await switchBranch('main');
        assertStripsMatchOrder('synth', ['dev-a']);

        // Start switch A -> B (hangs on deferred external plugin activation for inst-b).
        const switchToB = switchBranch(branchB);
        await vi.waitFor(() => {
            expect(audioEngine.getTrackStrip('synth')?.deviceNodes.map((d) => d.deviceId)).toEqual(['dev-b']);
        });

        // Rapidly switch B -> C while B's activation is still pending.
        await switchBranch(branchC);
        assertStripsMatchOrder('synth', ['dev-c']);

        // Now resolve B's deferred activation and await the superseded switch.
        deferredB.resolve({
            instance_id: 'inst-b',
            plugin_id: 'plugin-b',
            parameters: [],
            latency_ms: 0,
            tail_samples: 0,
            tail_sequence: 0,
            engine_plugin_id: null,
        });
        await switchToB;

        assertStripsMatchOrder('synth', ['dev-c']);
        expect(ensureTrackStrips().status).toBe('ready');
    });

    it('ignores a rejected deferred activation from a superseded branch reconciliation', async () => {
        hostedPluginProjectIdentity.setProvider(() => 'project-rapid-reject');
        const deferredB = createDeferred<{
            instance_id: unknown;
            plugin_id: unknown;
            parameters: never[];
            latency_ms: number;
            tail_samples: number;
            tail_sequence: number;
            engine_plugin_id: null;
        }>();
        vi.stubGlobal('sourdaw', {
            invoke: (command: string, args: unknown[]) => {
                if (command === 'load_plugin' && args[1] === 'inst-b-reject') {
                    return deferredB.promise;
                }
                return Promise.resolve(undefined);
            },
            listen: () => () => {},
        });

        const trackA = createTrack({ id: 'synth', name: 'Synth', kind: 'audio', withoutDefaultDevice: true });
        trackA.devices = [createEqDevice('dev-a', 0)];
        installTracks([trackA]);
        expect(ensureTrackStrips().status).toBe('ready');

        await forkProjectBranch('branch-b-reject');
        const branchB = getBranchIdByName('branch-b-reject');
        const trackB = createTrack({ id: 'synth', name: 'Synth', kind: 'audio', withoutDefaultDevice: true });
        trackB.devices = [
            {
                id: 'dev-b-reject',
                name: 'Hosted B',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'plugin-b',
                externalInstanceId: 'inst-b-reject',
            },
        ];
        installTracks([trackB]);

        await forkProjectBranch('branch-c-reject');
        const branchC = getBranchIdByName('branch-c-reject');
        const trackC = createTrack({ id: 'synth', name: 'Synth', kind: 'audio', withoutDefaultDevice: true });
        trackC.devices = [createDelayDevice('dev-c', 0.25)];
        installTracks([trackC]);

        await switchBranch('main');
        notifications.length = 0;

        const switchToB = switchBranch(branchB);
        await vi.waitFor(() => {
            expect(audioEngine.getTrackStrip('synth')?.deviceNodes.map((d) => d.deviceId)).toEqual(['dev-b-reject']);
        });

        await switchBranch(branchC);
        assertStripsMatchOrder('synth', ['dev-c']);

        deferredB.reject(new Error('late load failure'));
        await expect(switchToB).resolves.toBeUndefined();

        assertStripsMatchOrder('synth', ['dev-c']);
        expect(notifications.filter((n) => n.level === 'error')).toEqual([]);
        expect(ensureTrackStrips().status).toBe('ready');
    });

    it('deactivates outgoing strips and surfaces an actionable error when branch B has a routing cycle', async () => {
        const bus1A = createTrack({ id: 'bus-1', name: 'Bus 1', kind: 'bus', withoutDefaultDevice: true });
        const bus2A = createTrack({ id: 'bus-2', name: 'Bus 2', kind: 'bus', withoutDefaultDevice: true });
        bus1A.outputId = 'bus-2';
        bus2A.outputId = 'master';
        installTracks([bus1A, bus2A]);
        expect(ensureTrackStrips().status).toBe('ready');
        const bus1StripA = audioEngine.getTrackStrip('bus-1')!;
        expect(bus1StripA).toBeDefined();

        await forkProjectBranch('cycle-b');
        const cycleBranch = getBranchIdByName('cycle-b');
        const bus1B = createTrack({ id: 'bus-1', name: 'Bus 1', kind: 'bus', withoutDefaultDevice: true });
        const bus2B = createTrack({ id: 'bus-2', name: 'Bus 2', kind: 'bus', withoutDefaultDevice: true });
        bus1B.outputId = 'bus-2';
        bus2B.outputId = 'bus-1';
        installTracks([bus1B, bus2B]);

        await switchBranch('main');
        expect(audioEngine.getTrackStrip('bus-1')).toBeDefined();
        notifications.length = 0;

        await expect(switchBranch(cycleBranch)).rejects.toThrow(/bus-1|bus-2|routing cycle/i);
        expect(audioEngine.getTrackStrip('bus-1')).toBeUndefined();
        expect(audioEngine.getTrackStrip('bus-2')).toBeUndefined();
        expect(notifications.some((n) => n.level === 'error' && /bus-1|bus-2/.test(n.message))).toBe(true);

        // Switching back to main must rebuild retired BusNode facades cleanly with live edges.
        await switchBranch('main');
        const recoveredBus1 = audioEngine.getTrackStrip('bus-1')!;
        const recoveredBus2 = audioEngine.getTrackStrip('bus-2')!;
        expect(recoveredBus1).toBeDefined();
        expect(recoveredBus2).toBeDefined();
        expect(isConnected(recoveredBus1.carrierGate, recoveredBus2.gainNode)).toBe(true);
        expect(isConnected(recoveredBus2.carrierGate, audioEngine.masterGainNode)).toBe(true);
        expect(ensureTrackStrips().status).toBe('ready');
    });

    it('deactivates only the failed changed strip, preserves unrelated strips, and reports the strip id when device construction throws', async () => {
        const unrelatedA = createTrack({
            id: 'unrelated',
            name: 'Unrelated',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        unrelatedA.devices = [createCompressorDevice('unrelated-comp', -12)];
        const changedA = createTrack({ id: 'broken-strip', name: 'Broken', kind: 'audio', withoutDefaultDevice: true });
        changedA.devices = [createDelayDevice('old-delay', 0.2)];
        installTracks([unrelatedA, changedA]);
        expect(ensureTrackStrips().status).toBe('ready');

        await forkProjectBranch('broken-b');
        const brokenBranch = getBranchIdByName('broken-b');
        const unrelatedB = createTrack({
            id: 'unrelated',
            name: 'Unrelated',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        unrelatedB.devices = [createCompressorDevice('unrelated-comp', -12)];
        const changedB = createTrack({ id: 'broken-strip', name: 'Broken', kind: 'audio', withoutDefaultDevice: true });
        changedB.devices = [createEqDevice('new-eq', 3)];
        installTracks([unrelatedB, changedB]);

        await switchBranch('main');
        const unrelatedStripBefore = audioEngine.getTrackStrip('unrelated')!;
        expect(audioEngine.getTrackStrip('broken-strip')).toBeDefined();
        notifications.length = 0;
        failBiquadConstruction = new Error('physical biquad construction failed');

        await expect(switchBranch(brokenBranch)).rejects.toThrow(/broken-strip/);
        expect(audioEngine.getTrackStrip('broken-strip')).toBeUndefined();
        expect(audioEngine.getTrackStrip('unrelated')).toBe(unrelatedStripBefore);
        expect(notifications.some((n) => n.level === 'error' && n.message.includes('broken-strip'))).toBe(true);
    });
});
