import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultSoloModeState, soloModeStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    createTrack,
    ensureSendTargetLiveStrip,
    hostedPluginProjectIdentity,
    projectTrackToLiveStrip,
    restoreTrackSnapshot,
    runtimeGraphTopology,
} from '#/modules/Arrangement/useCases';
import {
    configureAudioDeviceRuntimeSink,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    initEngineDeviceCollaborators,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { sendTargetStripProjection } from '#/modules/Routing/useCases';

import { createMockAudioContext } from '../../../../helpers/__tests__/audioContext.mock';
import { ensureTrackStrips } from '../ensureTrackStrips';

fillAudioEngineToken();
const audioEngine = readAudioEngine();

// Only platform primitives are controlled. The projector, compiler, engine,
// TrackNode, BusNode and builtin EQ factory all execute their production code.
describe('project strip initialization before bus facade and send publication', () => {
    const originalContextProperties = Object.getOwnPropertyDescriptors(audioEngine.context);
    let edges: Map<object, Set<unknown>>;
    let platform: ReturnType<typeof createMockAudioContext>;
    let privateConstruction: Array<{ busId: string; published: boolean }>;
    let facades: Array<{ busId: string; devices: string[] }>;
    let expectedConstructionOrder: string[];
    let filterCount: number;

    function tracksWithSends(): Track[] {
        const source = createTrack({ id: 'source', name: 'Source', kind: 'audio', withoutDefaultDevice: true });
        const first = createTrack({ id: 'first-bus', name: 'First bus', kind: 'bus', withoutDefaultDevice: true });
        const later = createTrack({ id: 'later-bus', name: 'Later bus', kind: 'bus', withoutDefaultDevice: true });
        first.outputId = later.id;
        for (const bus of [first, later]) {
            bus.gain = 0.4;
            bus.devices = [
                {
                    id: `${bus.id}-eq`,
                    type: 'builtin-eq',
                    name: 'EQ',
                    bypassed: false,
                    parameterValues: { 'eq-low-gain': 2 },
                },
            ];
        }
        source.sends = [
            { busId: first.id, level: 0.3, preFader: true },
            { busId: later.id, level: 0.2, preFader: true },
        ];
        first.sends = [{ busId: later.id, level: 0.4, preFader: false }];
        return [source, first, later];
    }

    function addSidechainCompressor(track: Track, bypassed = false): string {
        const id = `${track.id}-sidechain`;
        track.devices.push({
            id,
            name: 'Sidechain compressor',
            type: 'builtin-sidechain-compressor',
            bypassed,
            parameterValues: {},
        });
        return id;
    }

    function installTracks(tracks: Track[]): void {
        restoreTrackSnapshot({ tracks, selectedTrackId: null });
        flushAutomergeStorageWrites();
    }

    function expectSend(sourceId: string, busId: string, preFader: boolean): void {
        const source = audioEngine.getTrackStrip(sourceId);
        const bus = audioEngine.getTrackStrip(busId);
        expect(source).toBeDefined();
        expect(bus).toBeDefined();
        if (!source || !bus) {
            throw new Error('Required real send endpoints were not published');
        }
        const tap = preFader ? source.preFaderSendGate : source.postFaderSendGate;
        const destinations = edges.get(tap);
        if (!destinations) {
            throw new Error('The real send tap has no recorded platform connections');
        }
        const sendGains = Array.from(destinations).filter(
            (node) => typeof node === 'object' && node !== null && edges.get(node)?.has(bus.gainNode)
        );
        expect(sendGains).toHaveLength(1);
    }

    beforeEach(() => {
        fillAudioEngineToken();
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
        privateConstruction = [];
        facades = [];
        filterCount = 0;
        expectedConstructionOrder = ['later-bus', 'first-bus'];
        // Keep current edges, rather than a connect-call history that would also
        // count disconnected speculative or rebuilt routes as live connections.
        for (const factoryName of [
            'createGain',
            'createStereoPanner',
            'createAnalyser',
            'createBiquadFilter',
            'createDelay',
        ] as const) {
            const factory = platform[factoryName].getMockImplementation();
            if (!factory) {
                throw new Error(`Missing platform primitive ${factoryName}`);
            }
            Object.defineProperty(audioEngine.context, factoryName, {
                configurable: true,
                value: () => {
                    if (factoryName === 'createBiquadFilter') {
                        const busId = expectedConstructionOrder[Math.floor(filterCount / 3)];
                        if (!busId) {
                            throw new Error('Unexpected EQ construction');
                        }
                        privateConstruction.push({ busId, published: audioEngine.getTrackStrip(busId) !== undefined });
                        filterCount++;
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
        const ensureBus = audioEngine.ensureBusStrip.bind(audioEngine);
        vi.spyOn(audioEngine, 'ensureBusStrip').mockImplementation((busId) => {
            facades.push({
                busId,
                devices: audioEngine.getTrackStrip(busId)?.deviceNodes.map((device) => device.deviceId) ?? [],
            });
            return ensureBus(busId);
        });
        sidechainStore.set({ routes: [] });
        createCrdtDoc('root');
        configureAutomergeStoragePort({
            getDoc: (id) => getCrdtDoc(id),
            getSemanticMessage: () => undefined,
            hasDoc: (id) => getCrdtDoc(id) !== undefined,
            mutateDoc: ({ docId, changeFn, message, snapshotTransaction, changedKeys }) =>
                mutateCrdtDoc({ id: docId, changeFn, message, snapshotTransaction, localSlots: changedKeys }),
        });
        configureRuntimeGraphProjectRevisionValidator((revision) => revision === captureProjectRevision());
        configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        sendTargetStripProjection.configure(ensureSendTargetLiveStrip);
        initEngineDeviceCollaborators();
        soloModeStore.set({ ...defaultSoloModeState, soloMode: 'sip' });
    });

    afterEach(() => {
        audioEngine.resetGraph();
        sidechainStore.set({ routes: [] });
        configureRuntimeGraphProjectRevisionValidator(null);
        configureRuntimeGraphTopologyValidator(null);
        audioEngine.setUseCaseDeviceCollaborators(null);
        restoreTrackSnapshot({ tracks: [], selectedTrackId: null });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        removeCrdtDoc('revision-change');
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

    it('constructs complete private bus chains before facades and acyclic sends, then rebuilds without duplication', () => {
        installTracks(tracksWithSends());
        const result = ensureTrackStrips();
        expect(
            privateConstruction,
            `Facades observed before real EQ construction: ${JSON.stringify(facades)}`
        ).toHaveLength(6);
        expect(result.status).toBe('ready');
        expect(privateConstruction).toEqual(
            ['later-bus', 'first-bus'].flatMap((busId) =>
                Array.from({ length: 3 }, () => ({ busId, published: false }))
            )
        );
        expect(facades).toEqual(['first-bus', 'later-bus'].map((busId) => ({ busId, devices: [`${busId}-eq`] })));
        for (const busId of ['first-bus', 'later-bus']) {
            expect(
                audioEngine
                    .getTrackStrip(busId)
                    ?.deviceNodes.map(({ deviceId, parameterIds }) => ({ deviceId, parameterIds }))
            ).toEqual([
                {
                    deviceId: `${busId}-eq`,
                    parameterIds: [
                        'eq-high-freq',
                        'eq-high-gain',
                        'eq-high-q',
                        'eq-low-freq',
                        'eq-low-gain',
                        'eq-low-q',
                        'eq-mid-freq',
                        'eq-mid-gain',
                        'eq-mid-q',
                    ],
                },
            ]);
            expect(
                audioEngine.getDeviceReadinessDiagnostics().devices.find((device) => device.deviceId === `${busId}-eq`)
            ).toMatchObject({ deviceId: `${busId}-eq`, status: 'ready', failureStage: null });
        }
        const first = audioEngine.getTrackStrip('first-bus');
        const later = audioEngine.getTrackStrip('later-bus');
        expect(edges.get(first!.carrierGate)?.has(later!.gainNode)).toBe(true);
        expectSend('source', 'first-bus', true);
        expectSend('first-bus', 'later-bus', false);
        expectSend('source', 'later-bus', true);
        expect(ensureTrackStrips().status).toBe('ready');
        expect(privateConstruction).toHaveLength(6);
        expectSend('source', 'first-bus', true);
    });

    it.each(['output-send', 'send-send', 'output-output', 'output-sidechain'] as const)(
        'refuses a restored %s cycle before any strip, facade or route publication',
        (relation) => {
            const tracks = tracksWithSends();
            const first = tracks[1]!;
            const later = tracks[2]!;
            if (relation === 'output-output') {
                later.outputId = first.id;
            } else if (relation === 'output-sidechain') {
                const targetDeviceId = addSidechainCompressor(first);
                sidechainStore.set({
                    routes: [
                        {
                            id: 'restored-return',
                            sourceTrackId: later.id,
                            targetTrackId: first.id,
                            targetDeviceId,
                            targetParameterId: 'threshold',
                            gain: 1,
                            tap: 'pre-fader',
                        },
                    ],
                });
            } else {
                later.sends = [{ busId: first.id, level: 0.2, preFader: true }];
                if (relation === 'send-send') {
                    first.outputId = 'master';
                }
            }
            installTracks(tracks);
            // Normal snapshot restoration keeps the invalid rows; admission must
            // refuse runtime effects without deleting saved project truth.
            const savedTracks = JSON.stringify(trackStore.value);
            const savedSidechains = JSON.stringify(sidechainStore.value);
            expect(ensureTrackStrips()).toMatchObject({
                status: 'failed',
                reason: expect.stringContaining('routing cycle'),
            });
            expect(privateConstruction).toEqual([]);
            expect(facades).toEqual([]);
            for (const track of tracks) {
                expect(audioEngine.getTrackStrip(track.id)).toBeUndefined();
            }
            expect(JSON.stringify(trackStore.value)).toBe(savedTracks);
            expect(JSON.stringify(sidechainStore.value)).toBe(savedSidechains);
        }
    );

    it.each(['missing-device', 'eq-target'] as const)(
        'retains a hydrated %s sidechain without inventing a cycle',
        (target) => {
            const tracks = tracksWithSends();
            installTracks(tracks);
            const route = {
                id: 'orphan-route',
                sourceTrackId: 'later-bus',
                targetTrackId: 'first-bus',
                targetDeviceId: target === 'missing-device' ? 'missing-device' : 'first-bus-eq',
                targetParameterId: 'threshold',
                gain: 1,
                tap: 'pre-fader' as const,
            };
            sidechainStore.set({ routes: [route] });
            flushAutomergeStorageWrites();
            expect(getCrdtDoc('root')?.sidechainRoutes).toEqual({ routes: [route] });
            sidechainStore.hydrate();
            expect(sidechainStore.value).toEqual({ routes: [route] });
            const savedTracks = JSON.stringify(trackStore.value);
            expect(ensureTrackStrips().status).toBe('ready');
            expect(privateConstruction).toHaveLength(6);
            expectSend('first-bus', 'later-bus', false);
            expect(JSON.stringify(trackStore.value)).toBe(savedTracks);
            expect(sidechainStore.value).toEqual({ routes: [route] });
            expect(getCrdtDoc('root')?.sidechainRoutes).toEqual({ routes: [route] });
        }
    );

    it.each([false, true])('replays a supported sidechain onto its real compressor when bypassed=%s', (bypassed) => {
        const tracks = tracksWithSends();
        const targetDeviceId = addSidechainCompressor(tracks[1]!, bypassed);
        installTracks(tracks);
        const route = {
            id: 'supported-route',
            sourceTrackId: 'source',
            targetTrackId: 'first-bus',
            targetDeviceId,
            targetParameterId: 'threshold',
            gain: 1,
            tap: 'pre-fader' as const,
        };
        sidechainStore.set({ routes: [route] });
        flushAutomergeStorageWrites();
        sidechainStore.hydrate();
        expect(ensureTrackStrips().status).toBe('ready');
        expect(privateConstruction).toHaveLength(6);
        const source = audioEngine.getTrackStrip(route.sourceTrackId)!;
        const target = audioEngine
            .getTrackStrip(route.targetTrackId)!
            .deviceNodes.find((device) => device.deviceId === targetDeviceId)!;
        expect(target.type).toBe('builtin-sidechain-compressor');
        // Observe the production preFaderTap -> alignment delay -> gain -> detector
        // connection, not a routing call or stored flag.
        const connectedKeys = Array.from(edges.get(source.preFaderTap) ?? []).filter(
            (delay) =>
                typeof delay === 'object' &&
                delay !== null &&
                Array.from(edges.get(delay) ?? []).some(
                    (gain) => typeof gain === 'object' && gain !== null && edges.get(gain)?.has(target.inputNode)
                )
        );
        expect(connectedKeys).toHaveLength(1);
        expect(sidechainStore.value).toEqual({ routes: [route] });
    });

    it('ignores cycles confined to dormant folder rows while restoring valid live output and send routes', () => {
        const tracks = tracksWithSends();
        const a = createTrack({ id: 'dormant-a', name: 'A', kind: 'folder', withoutDefaultDevice: true });
        const b = createTrack({ id: 'dormant-b', name: 'B', kind: 'folder', withoutDefaultDevice: true });
        a.outputId = b.id;
        b.sends = [{ busId: a.id, level: 0.5, preFader: false }];
        installTracks([...tracks, a, b]);
        expect(ensureTrackStrips().status).toBe('ready');
        expect(privateConstruction).toHaveLength(6);
        expect(audioEngine.getTrackStrip(a.id)).toBeUndefined();
        expect(audioEngine.getTrackStrip(b.id)).toBeUndefined();
        expectSend('first-bus', 'later-bus', false);
    });

    it.each(['muted', 'sip', 'pfl'] as const)('preserves %s bus gain and send gates after facade creation', (mode) => {
        const tracks = tracksWithSends();
        const first = tracks[1]!;
        first.soloSafe = false;
        first.muted = mode === 'muted';
        first.soloed = mode === 'pfl';
        tracks[0]!.soloed = mode === 'sip';
        soloModeStore.set({ ...defaultSoloModeState, soloMode: mode === 'pfl' ? 'pfl' : 'sip' });
        installTracks(tracks);
        expect(ensureTrackStrips().status).toBe('ready');
        const strip = audioEngine.getTrackStrip(first.id)!;
        expect(strip.deviceNodes.map((device) => device.deviceId)).toEqual([`${first.id}-eq`]);
        expect(strip.faderNode.gain.value).toBe(mode === 'pfl' ? 1 : 0.4);
        expect(strip.muted).toBe(mode !== 'pfl');
        expect(strip.postFaderGain.gain.value).toBe(mode === 'pfl' ? 1 : 0);
        expect(strip.soloGated).toBe(mode === 'sip');
        expect(strip.preFaderTap.gain.value).toBe(mode === 'sip' ? 0 : 1);
        expectSend('source', first.id, true);
    });

    it('does not publish a bus or wire sends when its real EQ constructor throws', () => {
        installTracks(tracksWithSends());
        Object.defineProperty(audioEngine.context, 'createBiquadFilter', {
            value: () => {
                throw new Error('physical biquad construction failed');
            },
            configurable: true,
        });
        expect(ensureTrackStrips()).toMatchObject({
            status: 'failed',
            reason: expect.stringContaining('physical biquad construction failed'),
        });
        expect(audioEngine.getTrackStrip('later-bus')).toBeUndefined();
        expect(audioEngine.getTrackStrip('first-bus')).toBeUndefined();
        expect(facades).toEqual([]);
        // Failed private construction disposes its token (TrackNode.dispose),
        // so the terminal record is absent while the failure count survives.
        expect(audioEngine.getDeviceReadinessDiagnostics()).toMatchObject({
            counts: { requested: 1, failed: 1, playableReady: 0 },
            devices: [],
        });
    });

    it.each(['empty', 'wrong nonempty'] as const)(
        'retains rejection of an existing %s bus instead of adopting it',
        (existing) => {
            const tracks = tracksWithSends();
            const bus = tracks[2]!;
            installTracks([
                {
                    ...bus,
                    devices: existing === 'empty' ? [] : [{ ...bus.devices[0]!, id: 'different-eq' }],
                    sends: [],
                },
            ]);
            expect(projectTrackToLiveStrip({ trackId: bus.id })).toMatchObject({
                acceptance: 'accepted',
                application: 'applied',
            });
            const before = audioEngine.getTrackStrip(bus.id);
            installTracks(tracks);
            facades.length = 0;
            expect(ensureTrackStrips()).toMatchObject({
                status: 'failed',
                reason: expect.stringContaining('Live source strip does not match'),
            });
            expect(audioEngine.getTrackStrip(bus.id)).toBe(before);
            expect(facades).toEqual([]);
        }
    );

    it.each(['runtime', 'project', 'topology'] as const)(
        'preserves stale %s snapshot rejection without constructors or publication',
        (stale) => {
            const bus = tracksWithSends()[2]!;
            installTracks([bus]);
            const snapshot = {
                schemaVersion: 1,
                command: 'initialize-track-strip',
                correlation: {
                    appRevision: audioEngine.getRuntimeGraphRevision(),
                    projectRevision: captureProjectRevision(),
                },
                nodes: [runtimeGraphTopology.createWebAudioNode(bus)],
                output: { kind: 'output', sourceId: bus.id, targetId: 'master' },
                parameters: [],
            };
            if (stale === 'runtime') {
                audioEngine.ensureTrackStrip('unrelated');
            }
            if (stale === 'project') {
                createCrdtDoc('revision-change');
            }
            if (stale === 'topology') {
                installTracks([{ ...bus, devices: [] }]);
            }
            expect(audioEngine.initializeTrackStripFromSnapshot(snapshot)).toMatchObject({
                acceptance: 'rejected',
                application: 'not-applied',
            });
            expect(audioEngine.getTrackStrip(bus.id)).toBeUndefined();
            expect(privateConstruction).toEqual([]);
            expect(facades).toEqual([]);
        }
    );

    it('rejects ambiguous bus ownership before creating any facade', () => {
        const tracks = tracksWithSends();
        const duplicateBus = { ...tracks[1]!, name: 'Duplicate bus owner' };
        // Restore deduplicates track IDs. Exercise the unsanitized store projection
        // directly, as the legacy-kind and projector admission specs do.
        configureAutomergeStoragePort(null);
        trackStore.set({ tracks: [...tracks, duplicateBus], selectedTrackId: null });
        expect(trackStore.value?.tracks.filter((track) => track.id === 'first-bus')).toHaveLength(2);
        expect(ensureTrackStrips()).toMatchObject({
            status: 'failed',
            reason: 'The project has an ambiguous bus owner',
        });
        expect(facades).toEqual([]);
        expect(privateConstruction).toEqual([]);
    });

    it('does not create an ineligible send-target facade', () => {
        const source = createTrack({ id: 'source', name: 'Source', kind: 'audio' });
        const target = createTrack({ id: 'target', name: 'Dormant VCA', kind: 'audio' });
        Object.defineProperty(target, 'kind', { value: 'vca' });
        source.sends = [{ busId: target.id, level: 0.5, preFader: true }];
        // Restore sanitizes legacy kinds. Exercise the legacy current projection
        // directly, as the existing projector admission specs do.
        configureAutomergeStoragePort(null);
        trackStore.set({ tracks: [source, target], selectedTrackId: null });
        expect(trackStore.value?.tracks.find((track) => track.id === target.id)).toMatchObject({ kind: 'vca' });
        expect(ensureTrackStrips().status).toBe('ready');
        expect(audioEngine.getTrackStrip(source.id)).toBeDefined();
        expect(audioEngine.getTrackStrip(target.id)).toBeUndefined();
        expect(facades).toEqual([]);
    });

    it.each(['source', 'send target'] as const)('stops before facade creation for an ambiguous %s', (ambiguous) => {
        const source = createTrack({ id: 'source', name: 'Source', kind: 'audio' });
        const target = createTrack({ id: 'target', name: 'Target', kind: 'audio' });
        source.sends = [{ busId: target.id, level: 0.5, preFader: false }];
        const originalOwner = ambiguous === 'source' ? source : target;
        const duplicateOwner = { ...originalOwner, name: 'Duplicate routing owner' };
        // Restore deduplicates track IDs. Exercise the unsanitized store projection
        // directly, as the legacy-kind and projector admission specs do.
        configureAutomergeStoragePort(null);
        trackStore.set({ tracks: [source, target, duplicateOwner], selectedTrackId: null });
        expect(ensureTrackStrips().status).toBe('failed');
        expect(facades).toEqual([]);
        expect(audioEngine.getTrackStrip(ambiguous === 'source' ? source.id : target.id)).toBeUndefined();
    });

    it('rejects an initialization captured before an identical bus is removed and recreated', () => {
        const bus = tracksWithSends()[2]!;
        bus.sends = [];
        expectedConstructionOrder = [bus.id, bus.id];
        installTracks([bus]);
        expect(projectTrackToLiveStrip({ trackId: bus.id })).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });
        const original = audioEngine.getTrackStrip(bus.id);
        const snapshot = {
            schemaVersion: 1,
            command: 'initialize-track-strip',
            correlation: {
                appRevision: audioEngine.getRuntimeGraphRevision(),
                projectRevision: captureProjectRevision(),
            },
            nodes: [runtimeGraphTopology.createWebAudioNode(bus)],
            output: { kind: 'output', sourceId: bus.id, targetId: 'master' },
            parameters: [],
        };
        audioEngine.removeTrackStrip(bus.id);
        expect(projectTrackToLiveStrip({ trackId: bus.id })).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });
        const replacement = audioEngine.getTrackStrip(bus.id);
        expect(replacement).not.toBe(original);
        expect(audioEngine.initializeTrackStripFromSnapshot(snapshot)).toMatchObject({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: expect.stringContaining('stale'),
        });
        expect(audioEngine.getTrackStrip(bus.id)).toBe(replacement);
        expect(privateConstruction).toHaveLength(6);
    });

    it('loads a plugin by its scanned row id after a first activation that no row could serve', async () => {
        hostedPluginProjectIdentity.setProvider(() => 'project-1');
        const requestedIds: unknown[] = [];
        // The preload's bridge is the boundary with the native host; it takes arguments positionally.
        function invoke(command: string, [pluginId, instanceId]: unknown[]): Promise<unknown> {
            if (command !== 'load_plugin') {
                return Promise.resolve(undefined);
            }
            requestedIds.push(pluginId);
            if (pluginId !== 'new-path') {
                return Promise.reject(new Error('not in registry'));
            }
            return Promise.resolve({
                instance_id: instanceId,
                plugin_id: pluginId,
                parameters: [],
                latency_ms: 0,
                tail_samples: 0,
                tail_sequence: 0,
                engine_plugin_id: null,
            });
        }
        vi.stubGlobal('sourdaw', { invoke, listen: () => () => {} });
        onTestFinished(() => {
            vi.unstubAllGlobals();
            pluginScanStore.set(defaultPluginScanState);
        });
        const track = createTrack({ id: 'audio', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
        track.devices = [
            {
                id: 'hosted',
                name: 'Moved CLAP',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'old-path',
                externalPluginPortableId: 'clap:com.vendor.moved',
                externalInstanceId: 'hosted-instance',
            },
        ];
        installTracks([track]);
        async function activationsOfRebuild() {
            const result = ensureTrackStrips({ collectExternalPluginActivations: true });
            if (result.status !== 'ready') {
                throw new Error(result.reason);
            }
            return Promise.all(result.externalPluginActivations);
        }
        await expect(activationsOfRebuild()).resolves.toMatchObject([{ status: 'failed' }]);
        pluginScanStore.set({
            ...defaultPluginScanState,
            scannedPlugins: [
                {
                    id: 'new-path',
                    descriptor_id: 'com.vendor.moved',
                    name: 'Moved CLAP',
                    vendor: 'Vendor',
                    format: 'clap',
                    category: 'effect',
                    path: '/plugins/moved.clap',
                    version: '1.0',
                    num_inputs: 2,
                    num_outputs: 2,
                    num_parameters: 0,
                    has_custom_ui: false,
                },
            ],
        });

        await expect(activationsOfRebuild()).resolves.toMatchObject([{ status: 'active' }]);
        expect(requestedIds).toEqual(['old-path', 'com.vendor.moved', 'new-path']);
    });
});
