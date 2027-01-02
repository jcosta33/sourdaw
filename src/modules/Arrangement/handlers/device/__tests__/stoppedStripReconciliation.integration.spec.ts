import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    configureAudioDeviceRuntimeSink,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    initEngineDeviceCollaborators,
    mirrorDeviceChainDelta,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, redo, undo } from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import {
    BACTERIA_CORRECTED_LINEAR_CROSSOVER_REVISION,
    BACTERIA_LINEAR_CROSSOVER_REVISION_KEY,
} from '#/utils/bacteriaParameterReplay';

import { BACTERIA_DESCRIPTOR } from '../../../models/PluginDescriptors/BacteriaDescriptor';
import { BUILTIN_EFFECT_DESCRIPTORS } from '../../../models/PluginDescriptors/BuiltinEffectDescriptors';
import { FERMENTER_DESCRIPTOR } from '../../../models/PluginDescriptors/FermenterDescriptor';
import { GRAND_BOULE_DESCRIPTOR } from '../../../models/PluginDescriptors/GrandBouleDescriptor';
import { type Device, type Track, trackStore } from '../../../stores/trackStore';
import { createTrack } from '../../../useCases/createTrack';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { projectTrackToLiveStrip } from '../../../useCases/projectTrackToLiveStrip';
import { runtimeGraphTopology } from '../../../useCases/runtimeGraphTopology';

const PLAYBACK_MISMATCH_REASON =
    'Live source strip does not match the compiled device-chain delta during playback. Stop playback and retry to rebuild the track strip from the project.';

const GRAND_BOULE_PARAMETER_IDS = GRAND_BOULE_DESCRIPTOR.parameters
    .map(({ id }) => id)
    .sort((left, right) => left.localeCompare(right));
const FERMENTER_PARAMETER_IDS = FERMENTER_DESCRIPTOR.parameters
    .map(({ id }) => id)
    .sort((left, right) => left.localeCompare(right));

function declaredEffectParameterIds(effectType: string): string[] {
    const descriptor = BUILTIN_EFFECT_DESCRIPTORS.find((candidate) => candidate.id === effectType);
    if (!descriptor) {
        throw new Error(`Missing built-in descriptor for ${effectType}`);
    }
    return descriptor.parameters.map(({ id }) => id).sort((left, right) => left.localeCompare(right));
}

const audio = await vi.hoisted(async () => {
    const { createMockAudioContext } = await import('#/helpers/__tests__/audioContext.mock');
    const context = createMockAudioContext();
    const edges = new Map<object, Set<unknown>>();
    function recordNode<TNode extends object>(node: TNode): TNode {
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
        return node;
    }
    for (const name of [
        'createGain',
        'createStereoPanner',
        'createAnalyser',
        'createBiquadFilter',
        'createDynamicsCompressor',
        'createDelay',
    ] as const) {
        const factory = context[name].getMockImplementation();
        if (!factory) {
            throw new Error(`Missing controlled platform primitive ${name}`);
        }
        Object.defineProperty(context, name, { value: () => recordNode(factory()) });
    }
    vi.stubGlobal(
        'AudioContext',
        class {
            constructor() {
                return context;
            }
        }
    );
    class MeterWorklet {
        port = { postMessage: vi.fn(), close: vi.fn() };
        connect = vi.fn();
        disconnect = vi.fn();
    }
    vi.stubGlobal('AudioWorkletNode', MeterWorklet);
    return { context, edges, MeterWorklet };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return { ...actual, mirrorDeviceChainDelta: vi.fn(actual.mirrorDeviceChainDelta) };
});

let stopProjection: (() => void) | undefined;

function currentTrack(trackId = 'midi'): Track {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (!track) {
        throw new Error(`Missing authoritative track ${trackId}`);
    }
    return track;
}

function liveIds(trackId = 'midi'): string[] {
    const strip = readAudioEngine().getTrackStrip(trackId);
    return strip ? strip.deviceNodes.map((device) => device.deviceId) : [];
}

function seedGrandBouleTrack(warm: boolean): Track {
    const track = createTrack({ id: 'midi', name: 'MIDI', kind: 'midi', withoutDefaultDevice: true });
    const grandBoule: Device = {
        id: 'grand-boule',
        name: 'Grand Boule',
        type: 'grand-boule',
        bypassed: false,
        parameterValues: {},
    };
    track.devices = [grandBoule];
    trackStore.set({ tracks: [track], selectedTrackId: track.id });
    flushAutomergeStorageWrites();
    if (warm) {
        const projected = projectTrackToLiveStrip({ trackId: track.id });
        if (projected?.acceptance !== 'accepted' || projected.application !== 'applied') {
            throw new Error(`Expected warm strip initialization, got ${JSON.stringify(projected)}`);
        }
    }
    const editedState = { version: 1, data: { temperament: 'werckmeister-iii' } };
    trackStore.set({
        tracks: [
            {
                ...currentTrack(track.id),
                devices: [
                    {
                        ...grandBoule,
                        parameterValues: { lidPosition: 0.5, masterGain: 0.4 },
                        deviceState: editedState,
                    },
                ],
            },
        ],
        selectedTrackId: track.id,
    });
    flushAutomergeStorageWrites();
    clearUndoHistory();
    vi.mocked(mirrorDeviceChainDelta).mockClear();
    return structuredClone(currentTrack(track.id));
}

function seedFermenterTrack(warm: boolean): Track {
    const track = createTrack({ id: 'midi', name: 'MIDI', kind: 'midi', withoutDefaultDevice: true });
    const fermenter: Device = {
        id: 'fermenter',
        name: 'Fermenter',
        type: 'fermenter',
        bypassed: false,
        parameterValues: {},
    };
    track.devices = [fermenter];
    trackStore.set({ tracks: [track], selectedTrackId: track.id });
    flushAutomergeStorageWrites();
    if (warm) {
        const projected = projectTrackToLiveStrip({ trackId: track.id });
        if (projected?.acceptance !== 'accepted' || projected.application !== 'applied') {
            throw new Error(`Expected warm strip initialization, got ${JSON.stringify(projected)}`);
        }
    }
    trackStore.set({
        tracks: [
            {
                ...currentTrack(track.id),
                devices: [{ ...fermenter, parameterValues: { ampAttack: 0.003 } }],
            },
        ],
        selectedTrackId: track.id,
    });
    flushAutomergeStorageWrites();
    clearUndoHistory();
    vi.mocked(mirrorDeviceChainDelta).mockClear();
    return structuredClone(currentTrack(track.id));
}

function extractPlaybackDeltaRejection(failure: unknown) {
    expect(failure).toMatchObject({ name: 'AppActionCommittedError' });
    if (!(failure instanceof Error) || !(failure.cause instanceof AggregateError)) {
        throw new TypeError('Expected an aggregate post-commit failure');
    }
    return failure.cause.errors;
}

beforeEach(async () => {
    fillAudioEngineToken();
    fillActionDispatchRegisteredPorts();
    vi.clearAllMocks();
    vi.stubGlobal('AudioWorkletNode', audio.MeterWorklet);
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('stopped strip reconciliation');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    stopProjection = setupProjectionBridge();
    projectCrdtToStores();
    trackStore.set({ tracks: [], selectedTrackId: null });
    transportStore.set({ ...defaultTransportState, isPlaying: false, isRecording: false });
    flushAutomergeStorageWrites();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    clearUndoHistory();
    readAudioEngine().resetGraph();
    configureRuntimeGraphProjectRevisionValidator((revision) => revision === captureProjectRevision());
    configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    initEngineDeviceCollaborators();
    await readAudioEngine().initialize();
});

afterEach(() => {
    readAudioEngine().resetGraph();
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    configureRuntimeGraphProjectRevisionValidator(null);
    configureRuntimeGraphTopologyValidator(null);
    readAudioEngine().setUseCaseDeviceCollaborators(null);
    clearUndoHistory();
    clearHandlerRegistry();
    stopProjection?.();
    stopProjection = undefined;
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    vi.restoreAllMocks();
});

describe.each(['builtin-chorus', 'builtin-phaser'])('%s after edited Grand Boule while stopped', (effectType) => {
    it.each([false, true])(
        'inserts the effect with live strip %s, mirrors native, and preserves Undo/Redo',
        async (warm) => {
            const track = seedGrandBouleTrack(warm);
            await expect(
                executeAppAction({
                    type: 'addDevice',
                    payload: { trackId: track.id, deviceId: 'effect', deviceType: effectType },
                })
            ).resolves.toBeUndefined();

            const expectApplied = () => {
                const strip = readAudioEngine().getTrackStrip(track.id);
                const grandBoule = strip?.deviceNodes[0];
                const effect = strip?.deviceNodes[1];
                if (!strip || !grandBoule || !effect) {
                    throw new Error('Expected Grand Boule and effect nodes on strip');
                }
                expect(grandBoule.parameterIds).toEqual(GRAND_BOULE_PARAMETER_IDS);
                expect(effect.type).toBe(effectType);
                expect(effect.parameterIds).toEqual(declaredEffectParameterIds(effectType));
                expect(audio.edges.get(strip.gainNode)).toEqual(new Set([grandBoule.inputNode]));
                expect(audio.edges.get(grandBoule.outputNode)).toEqual(new Set([effect.inputNode]));
                expect(audio.edges.get(effect.outputNode)).toEqual(new Set([strip.preFaderTap]));
                expect(currentTrack().devices.map((device) => device.id)).toEqual(['grand-boule', 'effect']);
                expect(currentTrack().devices[0]?.parameterValues).toEqual({ lidPosition: 0.5, masterGain: 0.4 });
                expect(currentTrack().devices[0]?.deviceState).toEqual({
                    version: 1,
                    data: { temperament: 'werckmeister-iii' },
                });
            };

            expectApplied();
            expect(
                vi
                    .mocked(mirrorDeviceChainDelta)
                    .mock.calls.at(-1)?.[0]
                    .after.devices.map((device) => device.id)
            ).toEqual(['grand-boule', 'effect']);

            await undo();
            const undoneStrip = readAudioEngine().getTrackStrip(track.id);
            const undoneGrandBoule = undoneStrip?.deviceNodes[0];
            if (!undoneStrip || !undoneGrandBoule) {
                throw new Error('Expected Grand Boule node after Undo');
            }
            expect(currentTrack().devices.map((device) => device.id)).toEqual(['grand-boule']);
            expect(undoneStrip.deviceNodes).toHaveLength(1);
            expect(audio.edges.get(undoneStrip.gainNode)).toEqual(new Set([undoneGrandBoule.inputNode]));
            expect(audio.edges.get(undoneGrandBoule.outputNode)).toEqual(new Set([undoneStrip.preFaderTap]));

            await redo();
            expectApplied();
        }
    );
});

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
    return Array.isArray(value);
}

function summarizeDeltaNodeDevices(node: unknown): [string, number | undefined][] | undefined {
    if (!isRecord(node) || !isUnknownArray(node.devices)) {
        return undefined;
    }
    return node.devices.map((device) => {
        if (!isRecord(device)) {
            return ['<non-record>', undefined];
        }
        const id = typeof device.id === 'string' ? device.id : `<${typeof device.id}>`;
        const paramLen = isUnknownArray(device.parameterIds) ? device.parameterIds.length : undefined;
        return [id, paramLen];
    });
}

function summarizeApplyDeltaCall(input: unknown, result: { type: string; value?: unknown } | undefined) {
    const op = isRecord(input) ? input.operation : undefined;
    const before = isRecord(input) ? summarizeDeltaNodeDevices(input.before) : undefined;
    const after = isRecord(input) ? summarizeDeltaNodeDevices(input.after) : undefined;
    const res = result?.type === 'return' ? result.value : String(result?.type);
    return { op, b: before, a: after, res };
}

describe('stopped rebuild on genuine live-strip mismatch', () => {
    it('rebuilds a diverged Fermenter strip on builtin-phaser insert while stopped with clean Undo/Redo', async () => {
        const track = seedFermenterTrack(true);
        const engine = readAudioEngine();
        const waitResult = await engine.waitForDevices();
        const strip = engine.getTrackStrip(track.id);
        const node = strip?.deviceNodes[0];
        if (!strip || !node) {
            throw new Error('Expected warm Fermenter strip');
        }
        const initialParameterIds = node.parameterIds ? [...node.parameterIds] : [];
        node.parameterIds = ['foreign-parameter'];
        const applyDeltaSpy = vi.spyOn(engine, 'applyRuntimeGraphDelta');
        const initStripSpy = vi.spyOn(engine, 'initializeTrackStripFromSnapshot');
        const deactivateSpy = vi.spyOn(engine, 'deactivateTrackStrip');
        const setTrackGainSpy = vi.spyOn(engine, 'setTrackGain');
        const updateBypassSpy = vi.spyOn(engine, 'updateDeviceBypass');
        const updateDeviceParamSpy = vi.spyOn(engine, 'updateDeviceParam');

        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: track.id, deviceId: 'effect', deviceType: 'builtin-phaser' },
            })
        ).resolves.toBeUndefined();

        const rebuiltStrip = engine.getTrackStrip(track.id);
        const rebuiltFermenter = rebuiltStrip?.deviceNodes[0];
        const phaser = rebuiltStrip?.deviceNodes[1];
        if (!rebuiltStrip || !rebuiltFermenter || !phaser) {
            throw new Error('Expected rebuilt Fermenter and Phaser nodes');
        }
        expect(rebuiltFermenter.parameterIds).toEqual(FERMENTER_PARAMETER_IDS);
        expect(phaser.parameterIds).toEqual(declaredEffectParameterIds('builtin-phaser'));
        try {
            expect(updateDeviceParamSpy).toHaveBeenCalledWith('midi', 'fermenter', 'ampAttack', 0.003);
        } catch (error) {
            const diagnostic = {
                waitResult,
                initialParameterIdsLen: initialParameterIds.length,
                transport: {
                    isPlaying: transportStore.value?.isPlaying,
                    isRecording: transportStore.value?.isRecording,
                },
                sameStrip: rebuiltStrip === strip,
                sameNode: rebuiltFermenter === node,
                rebuiltParamLen: rebuiltFermenter.parameterIds?.length,
                devices: currentTrack().devices.map((device) => ({
                    id: device.id,
                    type: device.type,
                    params: device.parameterValues,
                })),
                applyDeltaCalls: applyDeltaSpy.mock.calls.map(([input], index) =>
                    summarizeApplyDeltaCall(input, applyDeltaSpy.mock.results[index])
                ),
                initStripCalls: initStripSpy.mock.results.map((result) =>
                    result.type === 'return' ? result.value : String(result.type)
                ),
                deactivateCalls: deactivateSpy.mock.calls,
                setTrackGainCalls: setTrackGainSpy.mock.calls,
                updateBypassCalls: updateBypassSpy.mock.calls,
                updateParamCalls: updateDeviceParamSpy.mock.calls,
            };
            throw new Error(`Stopped Fermenter updateDeviceParam diagnostic: ${JSON.stringify(diagnostic)}`, {
                cause: error,
            });
        }
        expect(audio.edges.get(rebuiltStrip.gainNode)).toEqual(new Set([rebuiltFermenter.inputNode]));
        expect(audio.edges.get(rebuiltFermenter.outputNode)).toEqual(new Set([phaser.inputNode]));
        expect(audio.edges.get(phaser.outputNode)).toEqual(new Set([rebuiltStrip.preFaderTap]));
        expect(
            vi
                .mocked(mirrorDeviceChainDelta)
                .mock.calls.at(-1)?.[0]
                .after.devices.map((device) => device.id)
        ).toEqual(['fermenter', 'effect']);

        await undo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['fermenter']);
        expect(readAudioEngine().getTrackStrip(track.id)?.deviceNodes).toHaveLength(1);
        expect(readAudioEngine().getTrackStrip(track.id)?.deviceNodes[0]?.parameterIds).toEqual(
            FERMENTER_PARAMETER_IDS
        );

        await redo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['fermenter', 'effect']);
        expect(liveIds(track.id)).toEqual(['fermenter', 'effect']);
    });

    it('rebuilds a diverged edited Grand Boule strip on builtin-chorus insert while stopped with clean Undo/Redo', async () => {
        const track = seedGrandBouleTrack(true);
        await readAudioEngine().waitForDevices();
        const node = readAudioEngine().getTrackStrip(track.id)?.deviceNodes[0];
        if (!node) {
            throw new Error('Expected warm Grand Boule node');
        }
        node.parameterIds = ['foreign-parameter'];
        const updateDeviceParamSpy = vi.spyOn(readAudioEngine(), 'updateDeviceParam');

        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: track.id, deviceId: 'effect', deviceType: 'builtin-chorus' },
            })
        ).resolves.toBeUndefined();

        const strip = readAudioEngine().getTrackStrip(track.id);
        const grandBoule = strip?.deviceNodes[0];
        const chorus = strip?.deviceNodes[1];
        if (!strip || !grandBoule || !chorus) {
            throw new Error('Expected rebuilt Grand Boule and Chorus nodes');
        }
        expect(grandBoule.parameterIds).toEqual(GRAND_BOULE_PARAMETER_IDS);
        expect(chorus.parameterIds).toEqual(declaredEffectParameterIds('builtin-chorus'));
        expect(updateDeviceParamSpy).toHaveBeenCalledWith('midi', 'grand-boule', 'lidPosition', 0.5);
        expect(updateDeviceParamSpy).toHaveBeenCalledWith('midi', 'grand-boule', 'masterGain', 0.4);
        expect(audio.edges.get(strip.gainNode)).toEqual(new Set([grandBoule.inputNode]));
        expect(audio.edges.get(grandBoule.outputNode)).toEqual(new Set([chorus.inputNode]));
        expect(audio.edges.get(chorus.outputNode)).toEqual(new Set([strip.preFaderTap]));
        expect(
            vi
                .mocked(mirrorDeviceChainDelta)
                .mock.calls.at(-1)?.[0]
                .after.devices.map((device) => device.id)
        ).toEqual(['grand-boule', 'effect']);

        await undo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['grand-boule']);
        expect(liveIds(track.id)).toEqual(['grand-boule']);

        await redo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['grand-boule', 'effect']);
        expect(liveIds(track.id)).toEqual(['grand-boule', 'effect']);
    });

    it('falls back to deactivation and rebuild when the live strip has unsorted parameterIds', async () => {
        const track = seedGrandBouleTrack(true);
        await readAudioEngine().waitForDevices();
        const initialStrip = readAudioEngine().getTrackStrip(track.id);
        const node = initialStrip?.deviceNodes[0];
        if (!initialStrip || !node) {
            throw new Error('Expected warm Grand Boule strip');
        }
        node.parameterIds = ['z-param', 'a-param'];
        const updateDeviceParamSpy = vi.spyOn(readAudioEngine(), 'updateDeviceParam');

        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: track.id, deviceId: 'effect', deviceType: 'builtin-chorus' },
            })
        ).resolves.toBeUndefined();

        const rebuiltStrip = readAudioEngine().getTrackStrip(track.id);
        const grandBoule = rebuiltStrip?.deviceNodes[0];
        const chorus = rebuiltStrip?.deviceNodes[1];
        if (!rebuiltStrip || !grandBoule || !chorus) {
            throw new Error('Expected deactivated and rebuilt strip');
        }
        expect(rebuiltStrip).not.toBe(initialStrip);
        expect(grandBoule.parameterIds).toEqual(GRAND_BOULE_PARAMETER_IDS);
        expect(chorus.parameterIds).toEqual(declaredEffectParameterIds('builtin-chorus'));
        expect(updateDeviceParamSpy).toHaveBeenCalledWith('midi', 'grand-boule', 'lidPosition', 0.5);
        expect(updateDeviceParamSpy).toHaveBeenCalledWith('midi', 'grand-boule', 'masterGain', 0.4);
        expect(
            vi
                .mocked(mirrorDeviceChainDelta)
                .mock.calls.at(-1)?.[0]
                .after.devices.map((device) => device.id)
        ).toEqual(['grand-boule', 'effect']);
        expect(audio.edges.get(rebuiltStrip.gainNode)).toEqual(new Set([grandBoule.inputNode]));
        expect(audio.edges.get(grandBoule.outputNode)).toEqual(new Set([chorus.inputNode]));
        expect(audio.edges.get(chorus.outputNode)).toEqual(new Set([rebuiltStrip.preFaderTap]));
        const committed = getCrdtDoc<{ tracks?: { tracks: Track[] } }>('root')?.tracks?.tracks.find(
            (candidate) => candidate.id === track.id
        );
        expect(committed?.devices.map((device) => device.id)).toEqual(['grand-boule', 'effect']);
    });

    it('rebuilds a diverged live instrument node when adding nodeless yeast while stopped', async () => {
        const track = seedGrandBouleTrack(true);
        await readAudioEngine().waitForDevices();
        const node = readAudioEngine().getTrackStrip(track.id)?.deviceNodes[0];
        if (!node) {
            throw new Error('Expected warm Grand Boule node');
        }
        node.parameterIds = ['foreign-parameter'];
        const updateDeviceParamSpy = vi.spyOn(readAudioEngine(), 'updateDeviceParam');

        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: track.id, deviceId: 'yeast', deviceType: 'yeast' },
            })
        ).resolves.toBeUndefined();

        const strip = readAudioEngine().getTrackStrip(track.id);
        expect(strip?.deviceNodes).toHaveLength(1);
        expect(strip?.deviceNodes[0]?.parameterIds).toEqual(GRAND_BOULE_PARAMETER_IDS);
        expect(updateDeviceParamSpy).toHaveBeenCalledWith('midi', 'grand-boule', 'lidPosition', 0.5);
        expect(updateDeviceParamSpy).toHaveBeenCalledWith('midi', 'grand-boule', 'masterGain', 0.4);
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['grand-boule', 'yeast']);
        expect(
            vi
                .mocked(mirrorDeviceChainDelta)
                .mock.calls.at(-1)?.[0]
                .after.devices.map((device) => device.id)
        ).toEqual(['grand-boule', 'yeast']);

        await undo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['grand-boule']);
        expect(readAudioEngine().getTrackStrip(track.id)?.deviceNodes[0]?.parameterIds).toEqual(
            GRAND_BOULE_PARAMETER_IDS
        );

        await redo();
        expect(currentTrack().devices.map((device) => device.id)).toEqual(['grand-boule', 'yeast']);
        expect(readAudioEngine().getTrackStrip(track.id)?.deviceNodes[0]?.parameterIds).toEqual(
            GRAND_BOULE_PARAMETER_IDS
        );
    });
});

describe('playback and recording mismatch refusal', () => {
    it.each(['isPlaying', 'isRecording'] as const)(
        'refuses a diverged Grand Boule strip when %s is true and leaves live strip untouched',
        async (flag) => {
            const track = seedGrandBouleTrack(true);
            await readAudioEngine().waitForDevices();
            const strip = readAudioEngine().getTrackStrip(track.id);
            const node = strip?.deviceNodes[0];
            if (!strip || !node) {
                throw new Error('Expected warm Grand Boule strip');
            }
            node.parameterIds = ['foreign-parameter'];
            transportStore.set({ ...defaultTransportState, isPlaying: false, isRecording: false, [flag]: true });

            const failure: unknown = await executeAppAction({
                type: 'addDevice',
                payload: { trackId: track.id, deviceId: 'effect', deviceType: 'builtin-chorus' },
            }).then(
                () => {
                    throw new Error('Expected committed runtime failure');
                },
                (error: unknown) => error
            );

            expect(extractPlaybackDeltaRejection(failure)).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        name: 'RuntimeDeviceDeltaPostCommitError',
                        outcome: {
                            acceptance: 'rejected',
                            application: 'not-applied',
                            reason: PLAYBACK_MISMATCH_REASON,
                        },
                    }),
                ])
            );
            expect(readAudioEngine().getTrackStrip(track.id)).toBe(strip);
            expect(strip.deviceNodes).toEqual([node]);
            expect(node.parameterIds).toEqual(['foreign-parameter']);
            expect(mirrorDeviceChainDelta).not.toHaveBeenCalled();
        }
    );

    it('refuses a hosted plugin with mismatched externalInstanceId while playing and leaves live strip untouched', async () => {
        const track = createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
        track.devices = [
            {
                id: 'ext-1',
                name: 'Hosted Plugin',
                type: 'external-plugin',
                externalPluginId: 'vst-1',
                externalInstanceId: 'inst-1',
                bypassed: false,
                parameterValues: { '0': 0.5 },
            },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: track.id });
        flushAutomergeStorageWrites();
        expect(projectTrackToLiveStrip({ trackId: track.id })).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });
        clearUndoHistory();
        vi.mocked(mirrorDeviceChainDelta).mockClear();

        const strip = readAudioEngine().getTrackStrip(track.id);
        const node = strip?.deviceNodes[0];
        if (!strip || !node) {
            throw new Error('Expected hosted plugin live strip');
        }
        node.externalInstanceId = 'stale-instance';
        transportStore.set({ ...defaultTransportState, isPlaying: true });

        const failure: unknown = await executeAppAction({
            type: 'addDevice',
            payload: { trackId: track.id, deviceId: 'effect', deviceType: 'builtin-chorus' },
        }).then(
            () => {
                throw new Error('Expected committed runtime failure');
            },
            (error: unknown) => error
        );

        expect(extractPlaybackDeltaRejection(failure)).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    name: 'RuntimeDeviceDeltaPostCommitError',
                    outcome: {
                        acceptance: 'rejected',
                        application: 'not-applied',
                        reason: PLAYBACK_MISMATCH_REASON,
                    },
                }),
            ])
        );
        expect(readAudioEngine().getTrackStrip(track.id)).toBe(strip);
        expect(strip.deviceNodes).toEqual([node]);
        expect(node.externalInstanceId).toBe('stale-instance');
        expect(mirrorDeviceChainDelta).not.toHaveBeenCalled();
    });

    it('refuses Bacteria with mismatched linearCrossoverRevision while playing and leaves live strip untouched', async () => {
        const track = createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio', withoutDefaultDevice: true });
        track.devices = [
            {
                id: 'bacteria-1',
                name: 'Bacteria',
                type: BACTERIA_DESCRIPTOR.id,
                bypassed: false,
                parameterValues: {
                    [BACTERIA_LINEAR_CROSSOVER_REVISION_KEY]: BACTERIA_CORRECTED_LINEAR_CROSSOVER_REVISION,
                },
            },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: track.id });
        flushAutomergeStorageWrites();
        expect(projectTrackToLiveStrip({ trackId: track.id })).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
        });
        clearUndoHistory();
        vi.mocked(mirrorDeviceChainDelta).mockClear();

        const strip = readAudioEngine().getTrackStrip(track.id);
        const node = strip?.deviceNodes[0];
        if (!strip || !node || !node.parameterIds) {
            throw new Error('Expected Bacteria live strip');
        }
        expect(node.parameterIds).toContain(BACTERIA_LINEAR_CROSSOVER_REVISION_KEY);
        const staleParameterIds = node.parameterIds.filter((id) => id !== BACTERIA_LINEAR_CROSSOVER_REVISION_KEY);
        node.parameterIds = staleParameterIds;
        transportStore.set({ ...defaultTransportState, isPlaying: true });

        const failure: unknown = await executeAppAction({
            type: 'addDevice',
            payload: { trackId: track.id, deviceId: 'effect', deviceType: 'builtin-chorus' },
        }).then(
            () => {
                throw new Error('Expected committed runtime failure');
            },
            (error: unknown) => error
        );

        expect(extractPlaybackDeltaRejection(failure)).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    name: 'RuntimeDeviceDeltaPostCommitError',
                    outcome: {
                        acceptance: 'rejected',
                        application: 'not-applied',
                        reason: PLAYBACK_MISMATCH_REASON,
                    },
                }),
            ])
        );
        expect(readAudioEngine().getTrackStrip(track.id)).toBe(strip);
        expect(strip.deviceNodes).toEqual([node]);
        expect(node.parameterIds).toEqual(staleParameterIds);
        expect(mirrorDeviceChainDelta).not.toHaveBeenCalled();
    });
});
