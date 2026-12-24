import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { load, save } from '@automerge/automerge';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, getPluginById } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { orderDeviceParametersForReplay } from '#/utils/devicePatchPrecedence';

import { GlutenInstance, initSync } from '../../../../../../public/wasm/daw-dsp/daw_dsp.js';
import { glutenStore } from '../../../stores/glutenStore';
import { setGlutenParamWithAudio } from '../setGlutenParamWithAudio';

// What the musician hears after turning Amount, against what the saved song
// plays when reopened. Only the live engine handle is stubbed, as a recorder;
// the recorded and saved parameters are then rendered by the shipped Gluten.

const engineWrites: [string, number][] = [];

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: (_trackId: string, _deviceId: string, paramId: string, value: number) => {
        engineWrites.push([paramId, value]);
    },
}));

const DEVICE_ID = 'gluten-1';
const SAMPLE_RATE = 48_000;
const BLOCK = 128;
const BLOCKS = 750;

let wasmMemory: WebAssembly.Memory;

beforeAll(() => {
    const bytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
    wasmMemory = initSync({ module: new WebAssembly.Module(bytes) }).memory;
});

/** Level of the second half of a steady -6 dBFS 1 kHz tone through Gluten. */
function renderRmsDb(writes: readonly (readonly [string, number])[]): number {
    const engine = new GlutenInstance(SAMPLE_RATE);
    for (const [paramId, value] of writes) {
        // The engine spells each camelCase parameter id in snake_case.
        engine.set_param(
            paramId.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
            value
        );
    }

    let energy = 0;
    let measured = 0;
    for (let block = 0; block < BLOCKS; block++) {
        const left = new Float32Array(wasmMemory.buffer, engine.get_input_left_ptr(), BLOCK);
        const right = new Float32Array(wasmMemory.buffer, engine.get_input_right_ptr(), BLOCK);
        for (let frame = 0; frame < BLOCK; frame++) {
            const time = (block * BLOCK + frame) / SAMPLE_RATE;
            left[frame] = 0.5 * Math.sin(2 * Math.PI * 1000 * time);
            right[frame] = left[frame]!;
        }

        const outputPtr = engine.process(BLOCK);
        if (block >= BLOCKS / 2) {
            for (const sample of new Float32Array(wasmMemory.buffer, outputPtr, BLOCK)) {
                energy += sample * sample;
                measured++;
            }
        }
    }

    engine.free();
    return 10 * Math.log10(energy / measured);
}

function savedParameters(): Record<string, number> {
    const device = trackStore.value?.tracks[0]?.devices[0];
    if (!device) {
        throw new Error('Expected the Gluten device');
    }
    return { ...device.parameterValues };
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

describe('Gluten Amount survives save and reopen', () => {
    beforeEach(() => {
        engineWrites.length = 0;
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('gluten amount reopen');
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
        glutenStore.set({});
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        glutenStore.set({});
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each([
        ['VCA', 0],
        ['Opto', 1],
        ['FET', 2],
        ['Diode', 3],
    ])('plays the reopened %s song as loud as it played after turning Amount to 90', async (_name, topology) => {
        const plugin = getPluginById('gluten');
        if (!plugin) {
            throw new Error('Expected the Gluten descriptor');
        }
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
                                parameterValues: { ...placed, topology },
                            },
                        ],
                    },
                ],
            }).tracks,
        });
        flushAutomergeStorageWrites();
        const opened = orderDeviceParametersForReplay('gluten', savedParameters());

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await vi.waitFor(() => {
            expect(savedParameters().amount).toBe(90);
        });
        const liveWrites = [...opened, ...engineWrites];
        const saved = savedParameters();

        saveAndReopen();
        expect(savedParameters()).toEqual(saved);
        const reopenedWrites = orderDeviceParametersForReplay('gluten', savedParameters());

        const before = renderRmsDb(opened);
        const live = renderRmsDb(liveWrites);
        const reopened = renderRmsDb(reopenedWrites);
        console.info(
            `${String(_name)}: before ${before.toFixed(2)} dB, live ${live.toFixed(2)} dB, reopened ${reopened.toFixed(2)} dB, ` +
                `difference ${(reopened - live).toFixed(2)} dB; saved amount ${String(saved.amount)}, ` +
                `threshold ${String(saved.threshold)}, ratio ${String(saved.ratio)}`
        );

        expect(Math.abs(live - before)).toBeGreaterThan(0.5);
        expect(Math.abs(reopened - live)).toBeLessThan(0.1);
    });
});
