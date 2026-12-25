import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

await vi.hoisted(async () => {
    const { createMockAudioContext, createMockAudioNode } = await import('#/helpers/__tests__/audioContext.mock');
    vi.stubGlobal('AudioContext', createMockAudioContext);
    vi.stubGlobal('AudioWorkletNode', function MockAudioWorkletNode(this: object) {
        Object.assign(this, createMockAudioNode('audio-worklet'));
    });
});

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { configureAudioEngineRuntime } from '#/app/configureAudioEngineRuntime';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    configureAudioDeviceRuntimeSink,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import { createCrdtDoc, registerCrdtStorageRuntime, removeCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { sidechainStore } from '#/modules/Routing/stores';

import { createTrack } from '../../../models/Track';
import { defaultSoloModeState, soloModeStore } from '../../../stores/soloModeStore';
import { ArrangementEventBus, setArrangementEventBus } from '../../arrangementEventBus';
import { getArrangementHandlers } from '../../getArrangementHandlers';
import { projectTrackToLiveStrip } from '../../projectTrackToLiveStrip';
import { restoreTrackSnapshot } from '../../restoreTrackSnapshot';
import { applySoloLogic } from '../applySoloLogic';

fillAudioEngineToken();
const audioEngine = readAudioEngine();

class NoopArrangementEventBus extends ArrangementEventBus {
    async emit(): Promise<void> {}
}

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

type MockAudioParam = {
    value: number;
    setValueAtTime?: (...args: unknown[]) => unknown;
    setTargetAtTime?: (...args: unknown[]) => unknown;
    linearRampToValueAtTime?: (...args: unknown[]) => unknown;
};

function isMockAudioParam(value: unknown): value is MockAudioParam {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof Reflect.get(value, 'value') === 'number' &&
        typeof Reflect.get(value, 'setValueAtTime') === 'function'
    );
}

describe('audition send-fed return solo integration (#8783)', () => {
    const originalContextProperties = Object.getOwnPropertyDescriptors(audioEngine.context);
    let edges: Map<object, Set<unknown>>;

    beforeEach(() => {
        fillAudioEngineToken();
        fillCommandRegisteredPorts();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureAutomergeStoragePort(null);
        audioEngine.resetGraph();
        configureAudioEngineRuntime();
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        setArrangementEventBus(new NoopArrangementEventBus());
        soloModeStore.set({ ...defaultSoloModeState, soloMode: 'sip' });
        sidechainStore.set({ routes: [] });
        applySoloLogic({ applyActions: false, resetSavedGains: true });

        edges = new Map();
        const platform = audioEngine.context as unknown as Record<string, unknown>;
        const freshContext = createMockAudioContext();

        for (const method of [
            'createGain',
            'createStereoPanner',
            'createAnalyser',
            'createBiquadFilter',
            'createDelay',
        ] as const) {
            const createNode = freshContext[method] as (...args: unknown[]) => Record<string, unknown>;
            platform[method] = (...args: unknown[]) => {
                const node = createNode(...args);
                if (typeof node.connect === 'function' && typeof node.disconnect === 'function') {
                    const prevConnect = node.connect as (
                        destination: AudioNode | AudioParam,
                        output?: number,
                        input?: number
                    ) => unknown;
                    const prevDisconnect = node.disconnect as (
                        destination?: AudioNode | number,
                        output?: number,
                        outputIndex?: number
                    ) => unknown;
                    node.connect = (destination: AudioNode | AudioParam, output = 0, input = 0) => {
                        let set = edges.get(node);
                        if (!set) {
                            set = new Set();
                            edges.set(node, set);
                        }
                        set.add(destination);
                        return prevConnect(destination, output, input);
                    };
                    node.disconnect = (destination?: AudioNode | number, output?: number, outputIndex?: number) => {
                        if (destination === undefined) {
                            edges.delete(node);
                        } else if (typeof destination === 'object') {
                            edges.get(node)?.delete(destination);
                        }
                        return prevDisconnect(destination, output, outputIndex);
                    };

                    for (const propName of Object.getOwnPropertyNames(node)) {
                        const param = node[propName];
                        if (isMockAudioParam(param)) {
                            for (const paramMethod of [
                                'setValueAtTime',
                                'setTargetAtTime',
                                'linearRampToValueAtTime',
                            ] as const) {
                                const prevParamMethod = param[paramMethod];
                                if (typeof prevParamMethod === 'function') {
                                    param[paramMethod] = (...paramArgs: unknown[]) => {
                                        if (typeof paramArgs[0] === 'number') {
                                            param.value = paramArgs[0];
                                        }
                                        return prevParamMethod(...paramArgs);
                                    };
                                }
                            }
                        }
                    }
                }
                return node;
            };
        }
    });

    afterEach(() => {
        Object.defineProperties(audioEngine.context, originalContextProperties);
        audioEngine.resetGraph();
        configureRuntimeGraphProjectRevisionValidator(null);
        configureRuntimeGraphTopologyValidator(null);
        audioEngine.setUseCaseDeviceCollaborators(null);
        restoreTrackSnapshot({ tracks: [], selectedTrackId: null });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        vi.restoreAllMocks();
    });

    function findSendGainNode(
        sourceNode: AudioNode | undefined,
        targetBusGain: AudioNode | undefined
    ): GainNode | undefined {
        if (!sourceNode || !targetBusGain) {
            return undefined;
        }
        const candidates = edges.get(sourceNode as object);
        if (!candidates) {
            return undefined;
        }
        for (const candidate of candidates) {
            if (typeof candidate === 'object' && candidate !== null && edges.get(candidate)?.has(targetBusGain)) {
                return candidate as GainNode;
            }
        }
        return undefined;
    }

    it('lets producers audition a send-fed return in SIP without silencing its source or leaking dry output', async () => {
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
        master.outputId = 'hw_out';
        const source = createTrack({
            id: 'source',
            name: 'Source',
            kind: 'audio',
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        const unrelated = createTrack({
            id: 'unrelated',
            name: 'Unrelated',
            kind: 'audio',
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        const room = createTrack({
            id: 'room',
            name: 'Room',
            kind: 'bus',
            gain: 0.7,
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        room.soloSafe = false;
        const safeVerb = createTrack({
            id: 'safe-verb',
            name: 'Safe Verb',
            kind: 'bus',
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        safeVerb.soloSafe = true;

        restoreTrackSnapshot({ tracks: [master, source, unrelated, room, safeVerb], selectedTrackId: null });
        flushAutomergeStorageWrites();

        for (const id of ['master', 'source', 'unrelated', 'room', 'safe-verb']) {
            projectTrackToLiveStrip({ trackId: id });
        }

        await executeAppAction({
            type: 'addSend',
            payload: { trackId: 'source', busId: 'room', level: 0.65, preFader: false },
        });
        await executeAppAction({
            type: 'addSend',
            payload: { trackId: 'source', busId: 'safe-verb', level: 0.4, preFader: false },
        });

        await executeAppAction({
            type: 'soloTrack',
            payload: { trackId: 'room', soloed: true, expectedSoloed: false },
        });

        const sourceStrip = audioEngine.getTrackStrip('source');
        const unrelatedStrip = audioEngine.getTrackStrip('unrelated');
        const roomStrip = audioEngine.getTrackStrip('room');
        const safeVerbStrip = audioEngine.getTrackStrip('safe-verb');
        if (!sourceStrip || !unrelatedStrip || !roomStrip || !safeVerbStrip) {
            throw new Error('expected all strips to exist');
        }

        // Source stays ungated and unmuted so its post-fader send feeds Room,
        // while its direct output to Master is silenced at carrierGate.
        expect(sourceStrip.preFaderTap.gain.value).toBe(1);
        expect(sourceStrip.postFaderGain.gain.value).toBe(1);
        expect(sourceStrip.carrierGate.gain.value).toBe(0);
        expect(sourceStrip.postFaderSendGate.gain.value).toBe(1);
        expect(sourceStrip.preFaderSendGate.gain.value).toBe(1);

        const roomSendGain = findSendGainNode(sourceStrip.postFaderSendGate, roomStrip.gainNode);
        const safeVerbSendGain = findSendGainNode(sourceStrip.postFaderSendGate, safeVerbStrip.gainNode);
        expect(roomSendGain?.gain.value).toBe(0.65);
        expect(safeVerbSendGain?.gain.value).toBe(0);

        // Room stays audible; unrelated remains fully gated and muted.
        expect(roomStrip.preFaderTap.gain.value).toBe(1);
        expect(roomStrip.postFaderGain.gain.value).toBe(1);
        expect(roomStrip.faderNode.gain.value).toBe(0.7);
        expect(unrelatedStrip.preFaderTap.gain.value).toBe(0);
        expect(unrelatedStrip.postFaderGain.gain.value).toBe(0);

        // Clearing solo restores direct output and sibling send gain.
        await executeAppAction({
            type: 'soloTrack',
            payload: { trackId: 'room', soloed: false, expectedSoloed: true },
        });

        expect(sourceStrip.carrierGate.gain.value).toBe(1);
        expect(sourceStrip.postFaderGain.gain.value).toBe(1);
        expect(roomSendGain?.gain.value).toBe(0.65);
        expect(safeVerbSendGain?.gain.value).toBe(0.4);
        expect(unrelatedStrip.preFaderTap.gain.value).toBe(1);
        expect(unrelatedStrip.postFaderGain.gain.value).toBe(1);
    });

    it('supports cascaded sends (Source -> Delay -> Room) and PFL soloing with full restore', async () => {
        soloModeStore.set({ ...defaultSoloModeState, soloMode: 'pfl' });

        const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
        master.outputId = 'hw_out';
        const source = createTrack({
            id: 'source',
            name: 'Source',
            kind: 'audio',
            gain: 0.5,
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        const delay = createTrack({
            id: 'delay',
            name: 'Delay',
            kind: 'bus',
            gain: 0.6,
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        delay.soloSafe = false;
        const room = createTrack({
            id: 'room',
            name: 'Room',
            kind: 'bus',
            gain: 0.4,
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        room.soloSafe = false;

        restoreTrackSnapshot({ tracks: [master, source, delay, room], selectedTrackId: null });
        flushAutomergeStorageWrites();

        for (const id of ['master', 'source', 'delay', 'room']) {
            projectTrackToLiveStrip({ trackId: id });
        }

        await executeAppAction({
            type: 'addSend',
            payload: { trackId: 'source', busId: 'delay', level: 0.75, preFader: true },
        });
        await executeAppAction({
            type: 'addSend',
            payload: { trackId: 'delay', busId: 'room', level: 0.55, preFader: false },
        });

        await executeAppAction({
            type: 'soloTrack',
            payload: { trackId: 'room', soloed: true, expectedSoloed: false },
        });

        const sourceStrip = audioEngine.getTrackStrip('source');
        const delayStrip = audioEngine.getTrackStrip('delay');
        const roomStrip = audioEngine.getTrackStrip('room');
        if (!sourceStrip || !delayStrip || !roomStrip) {
            throw new Error('expected all strips to exist');
        }

        expect(sourceStrip.preFaderTap.gain.value).toBe(1);
        expect(sourceStrip.carrierGate.gain.value).toBe(0);
        expect(delayStrip.preFaderTap.gain.value).toBe(1);
        expect(delayStrip.carrierGate.gain.value).toBe(0);
        expect(roomStrip.preFaderTap.gain.value).toBe(1);
        expect(roomStrip.faderNode.gain.value).toBe(1);

        expect(findSendGainNode(sourceStrip.preFaderSendGate, delayStrip.gainNode)?.gain.value).toBe(0.75);
        expect(findSendGainNode(delayStrip.postFaderSendGate, roomStrip.gainNode)?.gain.value).toBe(0.55);

        await executeAppAction({
            type: 'soloTrack',
            payload: { trackId: 'room', soloed: false, expectedSoloed: true },
        });

        expect(sourceStrip.carrierGate.gain.value).toBe(1);
        expect(delayStrip.carrierGate.gain.value).toBe(1);
        expect(roomStrip.faderNode.gain.value).toBe(0.4);
    });

    it('reconciles live solo gating immediately when adding and removing sends while a return is soloed', async () => {
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
        master.outputId = 'hw_out';
        const source = createTrack({
            id: 'source',
            name: 'Source',
            kind: 'audio',
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        const room = createTrack({
            id: 'room',
            name: 'Room',
            kind: 'bus',
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        room.soloSafe = false;

        restoreTrackSnapshot({ tracks: [master, source, room], selectedTrackId: null });
        flushAutomergeStorageWrites();

        for (const id of ['master', 'source', 'room']) {
            projectTrackToLiveStrip({ trackId: id });
        }

        await executeAppAction({
            type: 'soloTrack',
            payload: { trackId: 'room', soloed: true, expectedSoloed: false },
        });

        const sourceStrip = audioEngine.getTrackStrip('source');
        const roomStrip = audioEngine.getTrackStrip('room');
        if (!sourceStrip || !roomStrip) {
            throw new Error('expected strips to exist');
        }

        // Before sending to Room, Source is fully solo-gated.
        expect(sourceStrip.preFaderTap.gain.value).toBe(0);
        expect(sourceStrip.postFaderGain.gain.value).toBe(0);

        // Adding a send to the soloed Room immediately ungates Source and mutes its dry direct output.
        await executeAppAction({
            type: 'addSend',
            payload: { trackId: 'source', busId: 'room', level: 0.6, preFader: false },
        });

        expect(sourceStrip.preFaderTap.gain.value).toBe(1);
        expect(sourceStrip.postFaderGain.gain.value).toBe(1);
        expect(sourceStrip.carrierGate.gain.value).toBe(0);
        expect(findSendGainNode(sourceStrip.postFaderSendGate, roomStrip.gainNode)?.gain.value).toBe(0.6);

        // Removing the send immediately re-gates Source and resets carrierGate.
        await executeAppAction({
            type: 'removeSend',
            payload: { trackId: 'source', busId: 'room' },
        });

        expect(sourceStrip.preFaderTap.gain.value).toBe(0);
        expect(sourceStrip.postFaderGain.gain.value).toBe(0);
        expect(sourceStrip.carrierGate.gain.value).toBe(1);
    });

    it('supports real default soloSafe:true buses for direct and cascaded audition in both SIP and PFL', async () => {
        for (const soloMode of ['sip', 'pfl'] as const) {
            audioEngine.resetGraph();
            soloModeStore.set({ ...defaultSoloModeState, soloMode });
            applySoloLogic({ applyActions: false, resetSavedGains: true });

            const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
            master.outputId = 'hw_out';
            const source = createTrack({
                id: 'source',
                name: 'Source',
                kind: 'audio',
                gain: 0.5,
                outputId: 'master',
                withoutDefaultDevice: true,
            });
            // Real default buses (soloSafe defaults to true in createTrack).
            const delay = createTrack({
                id: 'delay',
                name: 'Delay',
                kind: 'bus',
                gain: 0.6,
                outputId: 'master',
                withoutDefaultDevice: true,
            });
            const room = createTrack({
                id: 'room',
                name: 'Room',
                kind: 'bus',
                gain: 0.4,
                outputId: 'master',
                withoutDefaultDevice: true,
            });
            const hall = createTrack({
                id: 'hall',
                name: 'Hall',
                kind: 'bus',
                gain: 0.7,
                outputId: 'master',
                withoutDefaultDevice: true,
            });
            expect(delay.soloSafe).toBe(true);
            expect(room.soloSafe).toBe(true);
            expect(hall.soloSafe).toBe(true);

            restoreTrackSnapshot({ tracks: [master, source, delay, room, hall], selectedTrackId: null });
            flushAutomergeStorageWrites();

            for (const id of ['master', 'source', 'delay', 'room', 'hall']) {
                projectTrackToLiveStrip({ trackId: id });
            }

            await executeAppAction({
                type: 'addSend',
                payload: { trackId: 'source', busId: 'delay', level: 0.75, preFader: false },
            });
            await executeAppAction({
                type: 'addSend',
                payload: { trackId: 'delay', busId: 'room', level: 0.55, preFader: false },
            });
            await executeAppAction({
                type: 'addSend',
                payload: { trackId: 'delay', busId: 'hall', level: 0.45, preFader: false },
            });

            await executeAppAction({
                type: 'soloTrack',
                payload: { trackId: 'room', soloed: true, expectedSoloed: false },
            });

            const sourceStrip = audioEngine.getTrackStrip('source');
            const delayStrip = audioEngine.getTrackStrip('delay');
            const roomStrip = audioEngine.getTrackStrip('room');
            const hallStrip = audioEngine.getTrackStrip('hall');
            if (!sourceStrip || !delayStrip || !roomStrip || !hallStrip) {
                throw new Error('expected all strips to exist');
            }

            // Neither Source nor default soloSafe Delay leaks dry output to Master.
            expect(sourceStrip.preFaderTap.gain.value).toBe(1);
            expect(sourceStrip.carrierGate.gain.value).toBe(0);
            expect(delayStrip.preFaderTap.gain.value).toBe(1);
            expect(delayStrip.carrierGate.gain.value).toBe(0);
            expect(findSendGainNode(sourceStrip.postFaderSendGate, delayStrip.gainNode)?.gain.value).toBe(0.75);
            expect(findSendGainNode(delayStrip.postFaderSendGate, roomStrip.gainNode)?.gain.value).toBe(0.55);
            // Sibling default soloSafe Hall send from Delay must be gated.
            expect(findSendGainNode(delayStrip.postFaderSendGate, hallStrip.gainNode)?.gain.value).toBe(0);

            expect(roomStrip.preFaderTap.gain.value).toBe(1);
            expect(roomStrip.postFaderGain.gain.value).toBe(1);
            expect(roomStrip.faderNode.gain.value).toBe(soloMode === 'pfl' ? 1 : 0.4);

            await executeAppAction({
                type: 'soloTrack',
                payload: { trackId: 'room', soloed: false, expectedSoloed: true },
            });

            expect(sourceStrip.carrierGate.gain.value).toBe(1);
            expect(delayStrip.carrierGate.gain.value).toBe(1);
            expect(findSendGainNode(delayStrip.postFaderSendGate, hallStrip.gainNode)?.gain.value).toBe(0.45);
            expect(roomStrip.faderNode.gain.value).toBe(0.4);
        }
    });

    it('reconciles live solo directOutputMuted when re-routing output between a feeder bus and Master while Room is soloed', async () => {
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
        master.outputId = 'hw_out';
        const source = createTrack({
            id: 'source',
            name: 'Source',
            kind: 'audio',
            outputId: 'sub-bus',
            withoutDefaultDevice: true,
        });
        const subBus = createTrack({
            id: 'sub-bus',
            name: 'SubBus',
            kind: 'bus',
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        const room = createTrack({
            id: 'room',
            name: 'Room',
            kind: 'bus',
            outputId: 'master',
            withoutDefaultDevice: true,
        });

        restoreTrackSnapshot({ tracks: [master, source, subBus, room], selectedTrackId: null });
        flushAutomergeStorageWrites();

        for (const id of ['master', 'room', 'sub-bus', 'source']) {
            projectTrackToLiveStrip({ trackId: id });
        }

        await executeAppAction({
            type: 'addSend',
            payload: { trackId: 'sub-bus', busId: 'room', level: 0.7, preFader: false },
        });
        await executeAppAction({
            type: 'soloTrack',
            payload: { trackId: 'room', soloed: true, expectedSoloed: false },
        });

        const sourceStrip = audioEngine.getTrackStrip('source');
        const subBusStrip = audioEngine.getTrackStrip('sub-bus');
        if (!sourceStrip || !subBusStrip) {
            throw new Error('expected strips to exist');
        }

        // Source outputs into SubBus (which sends to Room), so Source direct output stays open.
        expect(sourceStrip.preFaderTap.gain.value).toBe(1);
        expect(sourceStrip.carrierGate.gain.value).toBe(1);
        expect(subBusStrip.carrierGate.gain.value).toBe(0);

        // Re-routing Source -> Master while Room is soloed must immediately gate Source.
        await executeAppAction({
            type: 'setTrackOutput',
            payload: { trackId: 'source', outputId: 'master', expectedOutputId: 'sub-bus' },
        });
        expect(sourceStrip.preFaderTap.gain.value).toBe(0);
        expect(sourceStrip.postFaderGain.gain.value).toBe(0);

        // Re-routing Source -> SubBus while Room is soloed must immediately reopen Source and its output edge.
        await executeAppAction({
            type: 'setTrackOutput',
            payload: { trackId: 'source', outputId: 'sub-bus', expectedOutputId: 'master' },
        });
        expect(sourceStrip.preFaderTap.gain.value).toBe(1);
        expect(sourceStrip.postFaderGain.gain.value).toBe(1);
        expect(sourceStrip.carrierGate.gain.value).toBe(1);
    });

    it('keeps a manually muted feeder silent on post-fader sends while preserving pre-fader cue sends', async () => {
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
        master.outputId = 'hw_out';
        const source = createTrack({
            id: 'source',
            name: 'Source',
            kind: 'audio',
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        source.muted = true;
        const room = createTrack({
            id: 'room',
            name: 'Room',
            kind: 'bus',
            outputId: 'master',
            withoutDefaultDevice: true,
        });

        restoreTrackSnapshot({ tracks: [master, source, room], selectedTrackId: null });
        flushAutomergeStorageWrites();

        for (const id of ['master', 'source', 'room']) {
            projectTrackToLiveStrip({ trackId: id });
        }

        await executeAppAction({
            type: 'addSend',
            payload: { trackId: 'source', busId: 'room', level: 0.8, preFader: true },
        });
        await executeAppAction({
            type: 'soloTrack',
            payload: { trackId: 'room', soloed: true, expectedSoloed: false },
        });

        const sourceStrip = audioEngine.getTrackStrip('source');
        const roomStrip = audioEngine.getTrackStrip('room');
        if (!sourceStrip || !roomStrip) {
            throw new Error('expected strips to exist');
        }

        expect(sourceStrip.preFaderTap.gain.value).toBe(1);
        expect(sourceStrip.postFaderGain.gain.value).toBe(0);
        expect(sourceStrip.carrierGate.gain.value).toBe(0);
        expect(findSendGainNode(sourceStrip.preFaderSendGate, roomStrip.gainNode)?.gain.value).toBe(0.8);
    });
});
