/**
 * A song whose Gluten Amount was turned sounds the same live, reopened and
 * exported, and undo brings back exactly the sound from before the turn.
 *
 * The turn is the command the knob commits. Every render runs the offline
 * render's own strategy, node wrapper, processor and shipped wasm; only the
 * live engine handle is stubbed, as a recorder of what it was sent.
 */

import { load, save } from '@automerge/automerge';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, getPluginById } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { orderDeviceParametersForReplay } from '#/utils/devicePatchPrecedence';

import { type Device } from '../../../models/TrackViewTypes';
import { importWorkletProcessor } from '../../../testing/importWorkletProcessor';
import { shippedWasmModule } from '../../../testing/shippedWasmModules';
import { installWorkletGlobals } from '../../../testing/wasmViewGrowthHarness';
import { createNativeDspStrategy } from '../NativeDspDeviceStrategy';

const engineWrites: [string, number][] = [];

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: (_trackId: string, _deviceId: string, paramId: string, value: number) => {
        engineWrites.push([paramId, value]);
    },
}));

vi.mock('#/infra/audioWorklet/workletInitShared', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/audioWorklet/workletInitShared')>()),
    ensureWorkletRegistered: vi.fn(() => Promise.resolve()),
    fetchWasmModule: () =>
        Promise.resolve({
            module: shippedWasmModule('/wasm/daw-dsp/daw_dsp_bg.wasm'),
            commit: vi.fn(),
            release: vi.fn(),
        }),
}));

type Processor = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

const DEVICE_ID = 'gluten-1';
const SAMPLE_RATE = 48_000;
const BLOCK = 128;
const BLOCKS = 750;

const { registry } = installWorkletGlobals<Processor>();
const processors: Processor[] = [];

/** An `AudioWorkletNode` whose port hands each message to the real processor, in order. */
class SimulatedAudioWorkletNode {
    readonly connect = vi.fn();
    readonly disconnect = vi.fn();
    readonly parameters = new Map();
    readonly port: MessagePort;

    constructor(_ctx: BaseAudioContext, name: string, options: AudioWorkletNodeOptions) {
        const Constructor = registry.get(name);
        if (!Constructor) {
            throw new Error(`${name} is not registered`);
        }
        const processor = new Constructor({ processorOptions: options.processorOptions });
        processors.push(processor);
        const listeners = new Set<(event: MessageEvent) => void>();
        const port = {
            onmessage: null as ((event: MessageEvent) => void) | null,
            postMessage: (data: unknown) => processor.port.onmessage?.({ data }),
            addEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
            removeEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
            close: vi.fn(),
        };
        processor.port.postMessage.mockImplementation((data: unknown) => {
            const event = { data } as MessageEvent;
            port.onmessage?.(event);
            for (const listener of [...listeners]) {
                listener(event);
            }
        });
        this.port = port as unknown as MessagePort;
    }
}

class FakeOfflineAudioContext {
    readonly currentTime = 0;
    readonly state = 'running';
    readonly sampleRate = SAMPLE_RATE;
}

beforeAll(async () => {
    vi.stubGlobal('AudioContext', class {});
    vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);
    vi.stubGlobal('AudioWorkletNode', SimulatedAudioWorkletNode);
    await importWorkletProcessor('gluten-processor');
});

afterAll(() => {
    vi.unstubAllGlobals();
});

/**
 * Level of the second half of a steady -6 dBFS 1 kHz tone through a Gluten the
 * offline route built from `parameterValues` and then sent `writes`.
 */
async function renderRmsDb(
    parameterValues: Record<string, number>,
    writes: readonly (readonly [string, number])[] = []
): Promise<number> {
    const device: Device = { id: DEVICE_ID, name: 'Gluten', type: 'gluten', bypassed: false, parameterValues };
    const ctx = new FakeOfflineAudioContext() as unknown as BaseAudioContext;
    const strategy = await createNativeDspStrategy(ctx, device);
    const processor = processors.at(-1)!;
    for (const [paramId, value] of writes) {
        strategy.setParam(paramId, value);
    }

    const input = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
    const output = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
    let energy = 0;
    let measured = 0;
    for (let block = 0; block < BLOCKS; block++) {
        for (let frame = 0; frame < BLOCK; frame++) {
            const sample = 0.5 * Math.sin((2 * Math.PI * 1000 * (block * BLOCK + frame)) / SAMPLE_RATE);
            input[0]![frame] = sample;
            input[1]![frame] = sample;
        }
        processor.process([input], [output]);
        if (block >= BLOCKS / 2) {
            for (const sample of output[0]!) {
                energy += sample * sample;
                measured++;
            }
        }
    }

    strategy.destroy();
    return 10 * Math.log10(energy / measured);
}

function savedParameters(): Record<string, number> {
    const device = trackStore.value?.tracks[0]?.devices[0];
    if (!device) {
        throw new Error('Expected the Gluten device');
    }
    return structuredClone(device.parameterValues);
}

function saveAndReopen(): void {
    flushAutomergeStorageWrites();
    const root = getCrdtDoc('root');
    if (!root) {
        throw new Error('Expected the project document');
    }
    const bytes = save(root);
    trackStore.set({ ...defaultTrackState, tracks: [] });
    flushAutomergeStorageWrites();
    replaceCrdtDoc({ id: 'root', doc: load(bytes) });
    trackStore.hydrate();
}

function placeGluten(overrides: Record<string, number>): void {
    const plugin = getPluginById('gluten');
    if (!plugin) {
        throw new Error('Expected the Gluten descriptor');
    }
    // A new device stores threshold -18 and ratio 4 at Amount 50, which Amount would not derive.
    const placed = Object.fromEntries(plugin.parameters.map((parameter) => [parameter.id, parameter.value]));
    trackStore.set({
        ...defaultTrackState,
        tracks: sanitizeTrackSnapshot({
            tracks: [
                {
                    id: 'bus-1',
                    name: 'Drum Bus',
                    kind: 'bus',
                    devices: [
                        {
                            id: DEVICE_ID,
                            name: 'Gluten',
                            type: 'gluten',
                            bypassed: false,
                            parameterValues: { ...placed, ...overrides },
                        },
                    ],
                },
            ],
        }).tracks,
    });
    flushAutomergeStorageWrites();
}

const TOPOLOGIES = ['VCA', 'Opto', 'FET', 'Diode'] as const;
type ExportCase = { title: string; overrides: Record<string, number> };
const CASES = TOPOLOGIES.flatMap((name, topology): ExportCase[] => {
    const second = (topology + 1) % TOPOLOGIES.length;
    return [
        { title: `${name} alone`, overrides: { topology } },
        {
            title: `${name} with ${TOPOLOGIES[second]!} blended in`,
            overrides: { topology, blendTopology: second, blendAmount: 0.5 },
        },
    ];
});

describe('Gluten Amount sounds the same live, reopened and exported', () => {
    beforeEach(() => {
        engineWrites.length = 0;
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('gluten amount export');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each(CASES)('$title: the export and the reopened song play what was heard', async ({ title, overrides }) => {
        placeGluten(overrides);
        const opened = savedParameters();

        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'amount', value: 90 },
        });
        const turnWrites = [...engineWrites];
        const before = await renderRmsDb(opened);
        const live = await renderRmsDb(opened, turnWrites);
        const exported = await renderRmsDb(savedParameters());
        saveAndReopen();
        const reopened = await renderRmsDb({}, orderDeviceParametersForReplay('gluten', savedParameters()));
        console.info(
            `${title}: before ${before.toFixed(2)} dB, live ${live.toFixed(2)} dB, ` +
                `exported ${exported.toFixed(2)} dB, reopened ${reopened.toFixed(2)} dB`
        );

        expect(Math.abs(live - before)).toBeGreaterThan(0.5);
        expect(Math.abs(exported - live)).toBeLessThan(0.1);
        expect(Math.abs(reopened - live)).toBeLessThan(0.1);
    });

    it.each(CASES)('$title: undo and redo bring back exactly what was heard', async ({ overrides }) => {
        placeGluten(overrides);
        const opened = savedParameters();
        const before = await renderRmsDb(opened);

        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'amount', value: 90 },
        });
        const turned = await renderRmsDb(opened, engineWrites);
        await undo();

        expect(await renderRmsDb(opened, engineWrites)).toBe(before);
        expect(savedParameters()).toEqual(opened);
        expect(await renderRmsDb(savedParameters())).toBe(before);

        await redo();

        expect(await renderRmsDb(opened, engineWrites)).toBe(turned);
        expect(await renderRmsDb(savedParameters())).toBeCloseTo(turned, 1);
    });
});
