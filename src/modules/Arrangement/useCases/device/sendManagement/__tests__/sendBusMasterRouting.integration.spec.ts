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
import { setSend } from '#/modules/Routing/useCases';
import { ensureTrackStrips } from '#/modules/Transport/useCases';

import { createTrack } from '../../../../models/Track';
import { defaultSoloModeState, soloModeStore } from '../../../../stores/soloModeStore';
import { trackStore } from '../../../../stores/trackStore';
import { ArrangementEventBus, setArrangementEventBus } from '../../../arrangementEventBus';
import { getArrangementHandlers } from '../../../getArrangementHandlers';
import { projectTrackToLiveStrip } from '../../../projectTrackToLiveStrip';
import { restoreTrackSnapshot } from '../../../restoreTrackSnapshot';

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

describe('send bus master routing integration', () => {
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

    it('routes a newly created bus send target through Master before Play or reopen and preserves transfer on cold reopen', async () => {
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
        master.gain = 0.8;
        master.outputId = 'hw_out';

        const fermenter = createTrack({ id: 'fermenter', name: 'Fermenter', kind: 'midi', withoutDefaultDevice: true });
        fermenter.gain = 0.8;
        fermenter.outputId = 'master';

        restoreTrackSnapshot({ tracks: [master, fermenter], selectedTrackId: null });
        flushAutomergeStorageWrites();

        projectTrackToLiveStrip({ trackId: 'master' });
        projectTrackToLiveStrip({ trackId: 'fermenter' });

        await executeAppAction({ type: 'createBus', payload: { name: 'Bus 1', busId: 'bus-1' } });
        await executeAppAction({
            type: 'addSend',
            payload: { trackId: 'fermenter', busId: 'bus-1', level: 0.5, preFader: true },
        });

        const busTrack = trackStore.value?.tracks.find((t) => t.id === 'bus-1');
        expect(busTrack?.outputId).toBe('master');
        expect(busTrack?.gain).toBe(0.8);

        const busStrip = audioEngine.getTrackStrip('bus-1');
        const masterStrip = audioEngine.getTrackStrip('master');
        expect(busStrip).toBeDefined();
        expect(masterStrip).toBeDefined();
        expect(busStrip?.outputId).toBe('master');
        expect(busStrip?.faderNode.gain.value).toBe(0.8);
        expect(masterStrip?.faderNode.gain.value).toBe(0.8);

        const carrierDestinations = edges.get(busStrip?.carrierGate as object);
        expect(carrierDestinations?.has(masterStrip?.gainNode)).toBe(true);
        expect(carrierDestinations?.has(audioEngine.masterGainNode)).toBe(false);

        expect(ensureTrackStrips()).toMatchObject({ status: 'ready' });

        audioEngine.resetGraph();
        expect(ensureTrackStrips()).toMatchObject({ status: 'ready' });
        const reopenedBusStrip = audioEngine.getTrackStrip('bus-1');
        const reopenedMasterStrip = audioEngine.getTrackStrip('master');
        expect(reopenedBusStrip?.outputId).toBe('master');
        const reopenedCarrierDestinations = edges.get(reopenedBusStrip?.carrierGate as object);
        expect(reopenedCarrierDestinations?.has(reopenedMasterStrip?.gainNode)).toBe(true);
        expect(reopenedCarrierDestinations?.has(audioEngine.masterGainNode)).toBe(false);
    });

    it('projects chained and hw_out bus routes with saved gains when previewing sends before addSend commits', () => {
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
        master.gain = 0.8;
        master.outputId = 'hw_out';

        const fermenter = createTrack({ id: 'fermenter', name: 'Fermenter', kind: 'midi', withoutDefaultDevice: true });
        fermenter.gain = 0.8;
        fermenter.outputId = 'master';

        const busOuter = createTrack({
            id: 'bus-outer',
            name: 'Bus Outer',
            kind: 'bus',
            gain: 0.65,
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        const busInner = createTrack({
            id: 'bus-inner',
            name: 'Bus Inner',
            kind: 'bus',
            gain: 0.45,
            outputId: 'bus-outer',
            withoutDefaultDevice: true,
        });
        const busHw = createTrack({
            id: 'bus-hw',
            name: 'Bus HW',
            kind: 'bus',
            gain: 0.35,
            outputId: 'hw_out',
            withoutDefaultDevice: true,
        });

        restoreTrackSnapshot({ tracks: [master, fermenter, busOuter, busInner, busHw], selectedTrackId: null });
        flushAutomergeStorageWrites();

        projectTrackToLiveStrip({ trackId: 'master' });
        projectTrackToLiveStrip({ trackId: 'fermenter' });

        setSend('fermenter', 'bus-inner', 0.5, true);
        setSend('fermenter', 'bus-hw', 0.5, true);

        const busOuterStrip = audioEngine.getTrackStrip('bus-outer');
        const busInnerStrip = audioEngine.getTrackStrip('bus-inner');
        const busHwStrip = audioEngine.getTrackStrip('bus-hw');
        const masterStrip = audioEngine.getTrackStrip('master');

        expect(busInnerStrip?.outputId).toBe('bus-outer');
        expect(busInnerStrip?.faderNode.gain.value).toBe(0.45);
        const innerDestinations = edges.get(busInnerStrip?.carrierGate as object);
        expect(innerDestinations?.has(busOuterStrip?.gainNode)).toBe(true);
        expect(innerDestinations?.has(masterStrip?.gainNode)).toBe(false);
        expect(innerDestinations?.has(audioEngine.masterGainNode)).toBe(false);

        expect(busOuterStrip?.outputId).toBe('master');
        expect(busOuterStrip?.faderNode.gain.value).toBe(0.65);
        const outerDestinations = edges.get(busOuterStrip?.carrierGate as object);
        expect(outerDestinations?.has(masterStrip?.gainNode)).toBe(true);

        expect(busHwStrip?.outputId).toBe('hw_out');
        expect(busHwStrip?.faderNode.gain.value).toBe(0.35);
        const hwDestinations = edges.get(busHwStrip?.carrierGate as object);
        expect(hwDestinations?.has(audioEngine.masterGainNode)).toBe(true);
        expect(hwDestinations?.has(masterStrip?.gainNode)).toBe(false);
    });

    it('keeps cold muted or solo-gated buses unmaterialized until send projection routes them through Master', async () => {
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
        master.gain = 0.8;
        master.outputId = 'hw_out';

        const fermenter = createTrack({ id: 'fermenter', name: 'Fermenter', kind: 'midi', withoutDefaultDevice: true });
        fermenter.gain = 0.8;
        fermenter.outputId = 'master';

        const busMuted = createTrack({
            id: 'bus-muted',
            name: 'Bus Muted',
            kind: 'bus',
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        busMuted.soloSafe = false;

        const busSoloMuted = createTrack({
            id: 'bus-solo-muted',
            name: 'Bus Solo Muted',
            kind: 'bus',
            outputId: 'master',
            withoutDefaultDevice: true,
        });
        busSoloMuted.soloSafe = false;

        restoreTrackSnapshot({ tracks: [master, fermenter, busMuted, busSoloMuted], selectedTrackId: null });
        flushAutomergeStorageWrites();

        projectTrackToLiveStrip({ trackId: 'master' });
        projectTrackToLiveStrip({ trackId: 'fermenter' });

        await executeAppAction({
            type: 'muteTrack',
            payload: { trackId: 'bus-muted', muted: true, expectedMuted: false },
        });
        await executeAppAction({
            type: 'soloTrack',
            payload: { trackId: 'fermenter', soloed: true, expectedSoloed: false },
        });

        expect(audioEngine.getTrackStrip('bus-muted')).toBeUndefined();
        expect(audioEngine.getTrackStrip('bus-solo-muted')).toBeUndefined();

        setSend('fermenter', 'bus-muted', 0.5, true);
        await executeAppAction({
            type: 'addSend',
            payload: { trackId: 'fermenter', busId: 'bus-solo-muted', level: 0.5, preFader: true },
        });

        const masterStrip = audioEngine.getTrackStrip('master');
        const busMutedStrip = audioEngine.getTrackStrip('bus-muted');
        const busSoloMutedStrip = audioEngine.getTrackStrip('bus-solo-muted');

        expect(busMutedStrip?.outputId).toBe('master');
        expect(busMutedStrip?.muted).toBe(true);
        expect(busMutedStrip?.soloGated).toBe(true);
        expect(busMutedStrip?.postFaderGain.gain.value).toBe(0);
        expect(busMutedStrip?.preFaderTap.gain.value).toBe(0);
        const mutedDestinations = edges.get(busMutedStrip?.carrierGate as object);
        expect(mutedDestinations?.has(masterStrip?.gainNode)).toBe(true);
        expect(mutedDestinations?.has(audioEngine.masterGainNode)).toBe(false);

        expect(busSoloMutedStrip?.outputId).toBe('master');
        expect(busSoloMutedStrip?.muted).toBe(true);
        expect(busSoloMutedStrip?.soloGated).toBe(true);
        expect(busSoloMutedStrip?.postFaderGain.gain.value).toBe(0);
        expect(busSoloMutedStrip?.preFaderTap.gain.value).toBe(0);
        const soloMutedDestinations = edges.get(busSoloMutedStrip?.carrierGate as object);
        expect(soloMutedDestinations?.has(masterStrip?.gainNode)).toBe(true);
        expect(soloMutedDestinations?.has(audioEngine.masterGainNode)).toBe(false);

        expect(ensureTrackStrips()).toMatchObject({ status: 'ready' });
    });

    it('does not fall through to a bare bus strip when send target projection declines a routing cycle', () => {
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
        master.gain = 0.8;
        master.outputId = 'hw_out';

        const fermenter = createTrack({ id: 'fermenter', name: 'Fermenter', kind: 'midi', withoutDefaultDevice: true });
        fermenter.gain = 0.8;
        fermenter.outputId = 'master';

        const busA = createTrack({
            id: 'bus-a',
            name: 'Bus A',
            kind: 'bus',
            outputId: 'bus-b',
            withoutDefaultDevice: true,
        });
        const busB = createTrack({
            id: 'bus-b',
            name: 'Bus B',
            kind: 'bus',
            outputId: 'bus-a',
            withoutDefaultDevice: true,
        });

        restoreTrackSnapshot({ tracks: [master, fermenter], selectedTrackId: null });
        flushAutomergeStorageWrites();

        projectTrackToLiveStrip({ trackId: 'master' });
        projectTrackToLiveStrip({ trackId: 'fermenter' });

        restoreTrackSnapshot({ tracks: [master, fermenter, busA, busB], selectedTrackId: null });
        flushAutomergeStorageWrites();

        setSend('fermenter', 'bus-a', 0.5, true);

        const fermenterStrip = audioEngine.getTrackStrip('fermenter');
        expect(fermenterStrip).toBeDefined();
        if (!fermenterStrip) {
            throw new Error('expected fermenterStrip');
        }
        expect(audioEngine.getTrackStrip('bus-a')).toBeUndefined();
        expect(audioEngine.getTrackStrip('bus-b')).toBeUndefined();
        expect(edges.get(fermenterStrip.preFaderSendGate)?.size ?? 0).toBe(0);
    });

    it('preserves the distinction between saved Master routing and explicit Hardware Out on a routed Toaster pad send before and after reopen', async () => {
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
        master.gain = 0.8;
        master.outputId = 'hw_out';

        const toasterParent = createTrack({
            id: 'toaster-parent',
            name: 'Toaster Parent',
            kind: 'folder',
            outputId: 'master',
        });
        toasterParent.devices = [
            {
                id: 'toaster-1',
                name: 'Toaster',
                type: 'toaster',
                bypassed: false,
                parameterValues: {},
            },
        ];

        const padChild = createTrack({
            id: 'pad-child',
            name: 'Pad Child',
            kind: 'midi',
            parentId: toasterParent.id,
            outputId: toasterParent.id,
            withoutDefaultDevice: true,
        });

        const busMaster = createTrack({
            id: 'bus-master',
            name: 'Bus Master',
            kind: 'bus',
            withoutDefaultDevice: true,
        });
        busMaster.outputId = 'master';
        const busHwOut = createTrack({ id: 'bus-hw', name: 'Bus HW', kind: 'bus', withoutDefaultDevice: true });
        busHwOut.outputId = 'hw_out';

        restoreTrackSnapshot({
            tracks: [master, toasterParent, padChild, busMaster, busHwOut],
            selectedTrackId: null,
        });
        flushAutomergeStorageWrites();

        projectTrackToLiveStrip({ trackId: 'master' });
        projectTrackToLiveStrip({ trackId: 'toaster-parent' });
        projectTrackToLiveStrip({ trackId: 'pad-child' });

        await executeAppAction({
            type: 'muteTrack',
            payload: { trackId: 'pad-child', muted: true, expectedMuted: false },
        });
        await executeAppAction({
            type: 'addSend',
            payload: { trackId: 'pad-child', busId: 'bus-master', level: 0.5, preFader: true },
        });
        await executeAppAction({
            type: 'addSend',
            payload: { trackId: 'pad-child', busId: 'bus-hw', level: 0.5, preFader: true },
        });

        const stripMaster = audioEngine.getTrackStrip('bus-master');
        const stripHw = audioEngine.getTrackStrip('bus-hw');
        const masterStrip = audioEngine.getTrackStrip('master');
        const padStrip = audioEngine.getTrackStrip('pad-child');

        expect(padStrip?.muted).toBe(true);
        expect(padStrip?.postFaderGain.gain.value).toBe(0);

        const preFaderSendTargets = Array.from(edges.get(padStrip?.preFaderSendGate as object) ?? []);
        expect(preFaderSendTargets.some((node) => edges.get(node as object)?.has(stripMaster?.gainNode))).toBe(true);
        expect(preFaderSendTargets.some((node) => edges.get(node as object)?.has(stripHw?.gainNode))).toBe(true);

        expect(stripMaster?.outputId).toBe('master');
        expect(stripHw?.outputId).toBe('hw_out');

        const destMaster = edges.get(stripMaster?.carrierGate as object);
        expect(destMaster?.has(masterStrip?.gainNode)).toBe(true);
        expect(destMaster?.has(audioEngine.masterGainNode)).toBe(false);

        const destHw = edges.get(stripHw?.carrierGate as object);
        expect(destHw?.has(audioEngine.masterGainNode)).toBe(true);
        expect(destHw?.has(masterStrip?.gainNode)).toBe(false);

        audioEngine.resetGraph();
        expect(ensureTrackStrips()).toMatchObject({ status: 'ready' });

        const reopenedMaster = audioEngine.getTrackStrip('bus-master');
        const reopenedHw = audioEngine.getTrackStrip('bus-hw');
        const reopenedMasterStrip = audioEngine.getTrackStrip('master');

        expect(reopenedMaster?.outputId).toBe('master');
        expect(reopenedHw?.outputId).toBe('hw_out');

        const reopenedDestMaster = edges.get(reopenedMaster?.carrierGate as object);
        expect(reopenedDestMaster?.has(reopenedMasterStrip?.gainNode)).toBe(true);

        const reopenedDestHw = edges.get(reopenedHw?.carrierGate as object);
        expect(reopenedDestHw?.has(audioEngine.masterGainNode)).toBe(true);
    });
});
