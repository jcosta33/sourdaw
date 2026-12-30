import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { getHeads, load, save } from '@automerge/automerge';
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
import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { glutenStore } from '../../../stores/glutenStore';
import { getGlutenHandlers } from '../../getGlutenHandlers';
import { resetGlutenForProject } from '../../resetGlutenForProject';
import { hydrateGlutenPatchFromProject } from '../hydrateGlutenPatchFromProject';
import { setGlutenParamWithAudio } from '../setGlutenParamWithAudio';

// What the musician hears after changing VCA type, against what the song saves
// and plays when reopened. Only the live engine handle is stubbed, as a
// recorder; the recorded and saved parameters are rendered by the shipped
// Gluten.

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

/** One phase-coherent render of a steady 1 kHz tone, after `writes` in order. */
function render(writes: readonly (readonly [string, number])[]): number[] {
    const engine = new GlutenInstance(SAMPLE_RATE);
    for (const [paramId, value] of writes) {
        // The engine spells each camelCase parameter id in snake_case.
        engine.set_param(
            paramId.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
            value
        );
    }

    const rendered: number[] = [];
    for (let block = 0; block < BLOCKS; block++) {
        const left = new Float32Array(wasmMemory.buffer, engine.get_input_left_ptr(), BLOCK);
        const right = new Float32Array(wasmMemory.buffer, engine.get_input_right_ptr(), BLOCK);
        for (let frame = 0; frame < BLOCK; frame++) {
            const time = (block * BLOCK + frame) / SAMPLE_RATE;
            left[frame] = 0.5 * Math.sin(2 * Math.PI * 1000 * time);
            right[frame] = left[frame]!;
        }

        const output = engine.process(BLOCK);
        rendered.push(...new Float32Array(wasmMemory.buffer, output, BLOCK));
    }

    engine.free();
    return rendered;
}

function largestDifference(left: readonly number[], right: readonly number[]): number {
    return left.reduce((largest, sample, index) => Math.max(largest, Math.abs(sample - right[index]!)), 0);
}

function savedParameters(): Record<string, number> {
    const device = trackStore.value?.tracks[0]?.devices[0];
    if (!device) {
        throw new Error('Expected the Gluten device');
    }
    return structuredClone(device.parameterValues);
}

function withoutParameter(parameterValues: Record<string, number>, omitted: string): Record<string, number> {
    return Object.fromEntries(Object.entries(parameterValues).filter(([name]) => name !== omitted));
}

function panelPatch() {
    return glutenStore.value?.[DEVICE_ID]?.patch ?? DEFAULT_PATCH;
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

function projectDocument() {
    flushAutomergeStorageWrites();
    const root = getCrdtDoc('root');
    if (!root) {
        throw new Error('Expected the project document');
    }
    return root;
}

function placeGluten(overrides: Record<string, number> = {}): void {
    const plugin = getPluginById('gluten');
    if (!plugin) {
        throw new Error('Expected the Gluten descriptor');
    }
    const placed = Object.fromEntries(plugin.parameters.map((parameter) => [parameter.id, parameter.value]));
    placeSaved({ ...placed, ...overrides });
}

/** A Gluten saved with exactly these values. */
function placeSaved(parameterValues: Record<string, number>): void {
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
                            parameterValues,
                        },
                    ],
                },
            ],
        }).tracks,
    });
    flushAutomergeStorageWrites();
}

describe('Gluten VCA type and Color survive save and reopen', () => {
    beforeEach(() => {
        resetGlutenForProject();
        engineWrites.length = 0;
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('gluten vca type reopen');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getGlutenHandlers());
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
        resetGlutenForProject();
        clearUndoHistory();
        clearHandlerRegistry();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        glutenStore.set({});
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('saves, shows and hears the Color the VCA type selects after a type change', async () => {
        placeGluten();
        const opened = orderDeviceParametersForReplay('gluten', savedParameters());

        setGlutenParamWithAudio(DEVICE_ID, 'vcaType', 2);
        await vi.waitFor(() => {
            expect(savedParameters().vcaType).toBe(2);
        });

        expect(savedParameters().vcaCharacter).toBe(0.008);
        hydrateGlutenPatchFromProject(DEVICE_ID);
        expect(panelPatch().vcaType).toBe(2);
        expect(panelPatch().vcaCharacter).toBe(0.008);
        expect(engineWrites.slice(-2)).toEqual([
            ['vcaType', 2],
            ['vcaCharacter', 0.008],
        ]);

        const live = render([...opened, ...engineWrites]);
        const saved = savedParameters();
        saveAndReopen();
        expect(savedParameters()).toEqual(saved);
        hydrateGlutenPatchFromProject(DEVICE_ID);
        expect(panelPatch().vcaType).toBe(2);
        expect(panelPatch().vcaCharacter).toBe(0.008);
        expect(
            largestDifference(live, render(orderDeviceParametersForReplay('gluten', savedParameters())))
        ).toBeLessThan(1e-6);
    });

    it('replays the Color turned after the type, not the type preset', () => {
        placeGluten({ vcaType: 2, vcaCharacter: 0.02 });
        const all = savedParameters();
        const writes = orderDeviceParametersForReplay('gluten', all);
        expect(writes.findIndex(([name]) => name === 'vcaType')).toBeLessThan(
            writes.findIndex(([name]) => name === 'vcaCharacter')
        );

        const colorOnly = withoutParameter(all, 'vcaType');
        const typeOnly = withoutParameter(all, 'vcaCharacter');
        const reopened = render(writes);
        const color = render(orderDeviceParametersForReplay('gluten', colorOnly));
        const type = render(orderDeviceParametersForReplay('gluten', typeOnly));

        expect(largestDifference(type, color)).toBeGreaterThan(1e-5);
        expect(largestDifference(reopened, color)).toBeLessThan(1e-6);
        expect(largestDifference(reopened, type)).toBeGreaterThan(1e-5);

        const heads = getHeads(projectDocument());
        saveAndReopen();
        hydrateGlutenPatchFromProject(DEVICE_ID);
        expect(getHeads(projectDocument())).toEqual(heads);
        expect(panelPatch().vcaType).toBe(2);
        expect(panelPatch().vcaCharacter).toBe(0.02);
        expect(render(orderDeviceParametersForReplay('gluten', savedParameters()))).toEqual(reopened);
    });

    it('shows the Color an older song plays when it saved only the VCA type', () => {
        placeSaved({ topology: 0, vcaType: 2, threshold: -18, ratio: 4 });
        const heads = getHeads(projectDocument());
        const heard = render(orderDeviceParametersForReplay('gluten', savedParameters()));

        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(panelPatch().vcaType).toBe(2);
        expect(panelPatch().vcaCharacter).toBe(0.008);
        saveAndReopen();
        hydrateGlutenPatchFromProject(DEVICE_ID);
        expect(getHeads(projectDocument())).toEqual(heads);
        expect(panelPatch().vcaCharacter).toBe(0.008);
        const reopened = render(orderDeviceParametersForReplay('gluten', savedParameters()));
        const coloured = render(
            orderDeviceParametersForReplay('gluten', { ...savedParameters(), vcaCharacter: 0.008 })
        );
        expect(largestDifference(heard, reopened)).toBeLessThan(1e-6);
        expect(largestDifference(reopened, coloured)).toBeLessThan(1e-6);
    });
});
