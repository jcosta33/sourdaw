import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { getHeads, getAllChanges, load, save } from '@automerge/automerge';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    captureAutomergeStorageTransactionScope,
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, getPluginById, setDeviceParameter } from '#/modules/Arrangement/useCases';
import {
    clearHandlerRegistry,
    macroStore,
    registerHandlerMap,
    undoNavigationStore,
    undoStore,
} from '#/modules/Command/stores';
import {
    captureUndoHistory,
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    executeVersionedCommandEnvelope,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    serializeVersionedCommandEnvelope,
    redo,
    resetActionReplayAuthority,
    restoreUndoHistory,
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
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { orderDeviceParametersForReplay } from '#/utils/devicePatchPrecedence';

import { GlutenInstance, initSync } from '../../../../../../public/wasm/daw-dsp/daw_dsp.js';
import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { glutenStore } from '../../../stores/glutenStore';
import { getGlutenHandlers } from '../../getGlutenHandlers';
import { resetGlutenForProject } from '../../resetGlutenForProject';
import { selectGlutenFactoryPreset } from '../../selectGlutenFactoryPreset';
import { hydrateGlutenPatchFromProject } from '../hydrateGlutenPatchFromProject';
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

function savedSettings(): number[] {
    const { amount, threshold, ratio } = savedParameters();
    return [amount!, threshold!, ratio!];
}

function panelSettings(): number[] {
    const { amount, threshold, ratio } = glutenStore.value?.[DEVICE_ID]?.patch ?? DEFAULT_PATCH;
    return [amount, threshold, ratio];
}

function projectDocument() {
    flushAutomergeStorageWrites();
    const root = getCrdtDoc('root');
    if (!root) {
        throw new Error('Expected the project document');
    }
    return root;
}

function nextFrame(): Promise<unknown> {
    return new Promise((resolve) => requestAnimationFrame(resolve));
}
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type Write = Readonly<{ paramId: string; value: number }>;

const AMOUNT_90 = { paramId: 'amount', value: 90 };
const THRESHOLD_MINUS_20 = { paramId: 'threshold', value: -20 };

function commitGroup(writes: readonly Write[]) {
    return executeAppActionBatch(
        writes.map(({ paramId, value }) => ({
            type: 'setDeviceParameter' as const,
            payload: { deviceId: DEVICE_ID, paramId, value },
        })),
        { groupId: 'amount-and-threshold', groupLabel: 'Amount and Threshold' }
    );
}

/** Takes the replay values off the history, as it was recorded before they existed. */
function recordHistoryAsBefore(): void {
    const history = captureUndoHistory();
    const past = history.past.map((entry) => {
        if (entry.kind === 'callback') {
            return entry;
        }
        const older = structuredClone(entry);
        for (const action of [older.inverseAction, older.redoAction]) {
            if (action?.type === 'setDeviceParameter') {
                delete action.payload.linkedValues;
                // Amount saved nothing else then, so a Threshold write after it found the placed one.
                if (action.payload.paramId === 'threshold' && action === older.inverseAction) {
                    action.payload.value = -18;
                }
                if (action.payload.paramId === 'threshold' && action === older.redoAction) {
                    action.payload.expectedValue = -18;
                }
            }
        }
        return older;
    });
    restoreUndoHistory({ ...history, past });
}

function replayedNow(): [string, number][] {
    return orderDeviceParametersForReplay('gluten', savedParameters());
}

/** Lets the action a released gesture dispatched finish: it queues behind this one, which changes nothing. */
async function settleActions(): Promise<void> {
    await executeAppAction({
        type: 'setDeviceParameter',
        payload: { deviceId: DEVICE_ID, paramId: 'attack', value: 10, deleteParameter: true },
    });
}

/** Runs one history step and checks what the project saves, the engine holds and the panel shows. */
async function expectStep(step: () => Promise<unknown>, settings: number[], attack: number): Promise<void> {
    await step();
    hydrateGlutenPatchFromProject(DEVICE_ID);

    expect(savedSettings()).toEqual(settings);
    expect(savedParameters().attack).toBe(attack);
    expect(panelSettings()).toEqual(settings);
    const held = new Map(engineWrites);
    expect(['amount', 'threshold', 'ratio'].map((paramId) => held.get(paramId))).toEqual(settings);
}

/** Holds every commit back in the command queue until the returned release runs. */
async function holdSaving(): Promise<() => Promise<void>> {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const snapshot = transactSnapshot(async () => {
        entered.resolve();
        await release.promise;
    });
    await entered.promise;
    return async () => {
        release.resolve();
        await snapshot;
    };
}

type ActionHistoryEntry = Extract<ReturnType<typeof captureUndoHistory>['past'][number], { kind: 'action' }>;

/** A real resting Amount release behind one held source commit and one open target gesture. */
async function emitRestingAmountPin(saved: Record<string, number>): Promise<ActionHistoryEntry> {
    placeSaved(saved);
    const before = undoStore.value?.past.length ?? 0;
    const handlers = getArrangementHandlers();
    const realHandler = handlers.setDeviceParameter;
    const sourceStarted = Promise.withResolvers<void>();
    const sourceGate = Promise.withResolvers<void>();
    clearHandlerRegistry();
    registerHandlerMap({
        ...handlers,
        setDeviceParameter: {
            ...realHandler,
            previewExecution: undefined,
            execute: async (action, context) => {
                const transactionScope = captureAutomergeStorageTransactionScope();
                if (action.payload.paramId === 'amount' && action.payload.value === 20) {
                    sourceStarted.resolve();
                    await sourceGate.promise;
                    return { status: 'no-write' };
                }
                return transactionScope(() => realHandler.execute(action, context));
            },
        },
    });
    registerHandlerMap(getGlutenHandlers());

    setGlutenParamWithAudio(DEVICE_ID, 'amount', 20);
    await sourceStarted.promise;
    setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20, true);
    setGlutenParamWithAudio(DEVICE_ID, 'amount', 50);
    await vi.waitFor(() => {
        expect(undoStore.value?.past.length ?? 0).toBe(before + 1);
        expect(savedParameters().amount).toBe(50);
    });

    const history = captureUndoHistory();
    const pin = history.past.at(-1);
    if (pin?.kind !== 'action') {
        throw new Error('Expected the bridge resting release in undo history');
    }

    engineWrites.length = 0;
    sourceGate.resolve();
    await vi.waitFor(() => {
        const writes = new Map(engineWrites);
        expect(writes.get('amount')).toBe(50);
        expect(writes.get('ratio')).toBe(saved.ratio ?? 5);
    });
    resetGlutenForProject();
    return pin;
}

describe('Gluten Amount survives save and reopen', () => {
    beforeEach(() => {
        resetGlutenForProject();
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

    it.each([
        ['VCA', 0],
        ['Opto', 1],
        ['FET', 2],
        ['Diode', 3],
    ])('plays the reopened %s song as loud as it played after turning Amount to 90', async (_name, topology) => {
        placeGluten({ topology });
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

    it('moves Threshold and Ratio with the drag and commits one undo step in one document change', async () => {
        placeGluten();
        const before = getAllChanges(projectDocument()).length;

        for (const amount of [60, 75, 90]) {
            setGlutenParamWithAudio(DEVICE_ID, 'amount', amount, true);
            await nextFrame();
        }
        expect(panelSettings()).toEqual([90, -36.5, 2 + 6 * 0.9]);
        expect(savedSettings()).toEqual([50, -18, 4]);
        expect(getAllChanges(projectDocument())).toHaveLength(before);

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await vi.waitFor(() => {
            expect(savedSettings()).toEqual([90, -36.5, 2 + 6 * 0.9]);
        });

        expect(getAllChanges(projectDocument())).toHaveLength(before + 1);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('plays and shows the saved sound again when a drag returns to the saved Amount', async () => {
        placeGluten();
        const opened = orderDeviceParametersForReplay('gluten', savedParameters());

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90, true);
        await nextFrame();
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 70, true);
        await nextFrame();
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 50, true);
        // Released before the last preview's frame ran.
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 50);

        expect(panelSettings()).toEqual([50, -18, 4]);
        expect(renderRmsDb([...opened, ...engineWrites])).toBeCloseTo(renderRmsDb(opened), 6);
        expect(savedSettings()).toEqual([50, -18, 4]);
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('opens an older song with its own Threshold and Ratio and writes nothing', () => {
        placeGluten({ amount: 90 });
        const heads = getHeads(projectDocument());
        const heard = renderRmsDb([
            ...orderDeviceParametersForReplay('gluten', savedParameters()).filter(([name]) => name !== 'amount'),
        ]);

        saveAndReopen();
        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(renderRmsDb(orderDeviceParametersForReplay('gluten', savedParameters()))).toBeCloseTo(heard, 6);
        expect(savedSettings()).toEqual([90, -18, 4]);
        expect(panelSettings()).toEqual([90, -18, 4]);
        expect(getHeads(projectDocument())).toEqual(heads);
        expect(engineWrites).toEqual([]);
    });

    it('sets all three from the agent command', async () => {
        placeGluten();

        await executeAppAction({
            type: 'setDeviceParameter',
            payload: {
                deviceId: DEVICE_ID,
                paramId: 'amount',
                value: 25,
                valueUnit: '%',
                expectedTrackId: 'bus-1',
                expectedDeviceType: 'gluten',
                expectedDeviceIds: [DEVICE_ID],
                expectedValue: 50,
            },
        });

        expect(savedSettings()).toEqual([25, -13.75, 3.5]);
    });

    it('lets a Threshold turned after Amount win, and keeps it after reopening', async () => {
        placeGluten();
        const setParameter = (paramId: string, value: number) =>
            executeAppAction({ type: 'setDeviceParameter', payload: { deviceId: DEVICE_ID, paramId, value } });

        await setParameter('amount', 90);
        await setParameter('threshold', -10);
        saveAndReopen();

        expect(savedSettings()).toEqual([90, -10, 2 + 6 * 0.9]);
    });

    it.each([
        { order: 'Threshold then Amount', writes: [THRESHOLD_MINUS_20, AMOUNT_90], saved: [90, -36.5, 2 + 6 * 0.9] },
        { order: 'Amount then Threshold', writes: [AMOUNT_90, THRESHOLD_MINUS_20], saved: [90, -20, 2 + 6 * 0.9] },
    ])('undoes a group of $order in one step and redoes it', async ({ writes, saved }) => {
        placeGluten();
        await commitGroup(writes);
        expect(savedSettings()).toEqual(saved);

        await undo();
        expect(savedSettings()).toEqual([50, -18, 4]);

        await redo();
        expect(savedSettings()).toEqual(saved);
    });

    it('advances undo navigation revision when grouped undo and redo write project truth', async () => {
        placeGluten();
        await commitGroup([AMOUNT_90, THRESHOLD_MINUS_20]);
        expect(savedSettings()).toEqual([90, -20, 2 + 6 * 0.9]);

        const committed = undoNavigationStore.value?.revision ?? 0;
        await undo();
        const undone = undoNavigationStore.value?.revision ?? 0;
        expect(undone).toBeGreaterThan(committed);
        expect(savedSettings()).toEqual([50, -18, 4]);

        await redo();
        expect(undoNavigationStore.value?.revision ?? 0).toBeGreaterThan(undone);
        expect(savedSettings()).toEqual([90, -20, 2 + 6 * 0.9]);
    });

    it.each([
        { history: 'Threshold then Amount', writes: [THRESHOLD_MINUS_20, AMOUNT_90], threshold: -20 },
        { history: 'Amount then Threshold', writes: [AMOUNT_90, THRESHOLD_MINUS_20], threshold: -20 },
        { history: 'Amount alone', writes: [AMOUNT_90], threshold: -18 },
    ])('undoes and redoes $history recorded before Amount saved the others', async ({ writes, threshold }) => {
        placeGluten();
        await commitGroup(writes);
        // What that older write saved: Amount and, if turned, Threshold. Nothing derived.
        placeGluten({ amount: 90, threshold });
        recordHistoryAsBefore();
        const opened = replayedNow();
        engineWrites.length = 0;

        await undo();
        expect(savedSettings()).toEqual([50, -18, 4]);
        expect(renderRmsDb([...opened, ...engineWrites])).toBeCloseTo(renderRmsDb(replayedNow()), 6);

        await redo();
        expect(savedSettings()).toEqual([90, threshold, 4]);
        expect(renderRmsDb([...opened, ...engineWrites])).toBeCloseTo(renderRmsDb(opened), 6);

        await undo();
        expect(savedSettings()).toEqual([50, -18, 4]);
    });

    it.each<{ name: string; saved: Record<string, number>; shown: number[] }>([
        { name: 'only its Amount', saved: { amount: 90 }, shown: [90, -36.5, 2 + 6 * 0.9] },
        { name: 'no Amount', saved: {}, shown: [50, -18, 4] },
    ])('sounds and shows as before after undo on a song with $name', async ({ saved, shown }) => {
        placeSaved(saved);
        hydrateGlutenPatchFromProject(DEVICE_ID);
        expect(panelSettings()).toEqual(shown);
        const opened = replayedNow();

        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'amount', value: 40 },
        });
        hydrateGlutenPatchFromProject(DEVICE_ID);
        await undo();
        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(savedParameters()).toEqual(saved);
        expect(panelSettings()).toEqual(shown);
        expect(renderRmsDb([...opened, ...engineWrites])).toBeCloseTo(renderRmsDb(opened), 6);
    });

    it.each<{ name: string; saved: Record<string, number>; shown: number[] }>([
        { name: 'an older Threshold and Ratio', saved: { threshold: -12, ratio: 3 }, shown: [50, -12, 3] },
        { name: 'nothing', saved: {}, shown: [50, -18, 4] },
        { name: 'Amount at the default', saved: { amount: 50, threshold: -12, ratio: 3 }, shown: [50, -12, 3] },
    ])('writes nothing when a released drag returns to the default over $name', async ({ saved, shown }) => {
        placeSaved(saved);
        hydrateGlutenPatchFromProject(DEVICE_ID);
        const opened = replayedNow();

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 20, true);
        await nextFrame();
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 50, true);
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 50);
        await nextFrame();
        await settleActions();

        expect(savedParameters()).toEqual(saved);
        expect(captureUndoHistory().past).toEqual([]);
        expect(panelSettings()).toEqual(shown);
        expect(renderRmsDb([...opened, ...engineWrites])).toBeCloseTo(renderRmsDb(opened), 6);
    });

    it('saves all three in one undo step when a released drag ends elsewhere', async () => {
        placeSaved({ threshold: -12, ratio: 3 });

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 20, true);
        await nextFrame();
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await settleActions();

        expect(savedSettings()).toEqual([90, -36.5, 2 + 6 * 0.9]);
        await undo();
        expect(savedParameters()).toEqual({ threshold: -12, ratio: 3 });
    });

    it('lets no queued preview overwrite what undo restored', async () => {
        placeGluten();
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'amount', value: 90 },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 30, true);
        await undo();
        await nextFrame();

        expect(savedSettings()).toEqual([50, -18, 4]);
        expect(engineWrites.slice(-3)).toEqual([
            ['amount', 50],
            ['threshold', -18],
            ['ratio', 4],
        ]);
    });

    it.each([
        { id: 'threshold', admitted: true },
        { id: 'makeup', admitted: false },
    ])('admits a command envelope carrying a value for $id: $admitted', async ({ id, admitted }) => {
        placeGluten();
        const stored = savedParameters()[id]!;
        const envelope = migrateLegacyAppActionToVersionedCommandEnvelope({
            action: {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: DEVICE_ID,
                    paramId: 'amount',
                    value: 90,
                    expectedDeviceType: 'gluten',
                    linkedValues: { [id]: { value: -12, expectedValue: stored } },
                },
            },
        });

        const outcome = await executeVersionedCommandEnvelope(serializeVersionedCommandEnvelope(envelope)).then(
            () => 'executed',
            (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : 'unknown')
        );

        expect(outcome).toContain(admitted ? 'executed' : 'AppActionConflictError');
        expect(savedParameters().amount).toBe(admitted ? 90 : 50);
        expect(savedParameters()[id]).toBe(admitted ? -12 : stored);
    });

    it('refuses a command envelope that says values set along without the device type', async () => {
        placeGluten();
        const before = savedParameters();
        const envelope = migrateLegacyAppActionToVersionedCommandEnvelope({
            action: {
                type: 'setDeviceParameter',
                payload: {
                    deviceId: DEVICE_ID,
                    paramId: 'amount',
                    value: 90,
                    linkedValues: { threshold: { value: -12, expectedValue: before.threshold! } },
                },
            },
        });

        const outcome = await executeVersionedCommandEnvelope(serializeVersionedCommandEnvelope(envelope)).then(
            () => 'executed',
            (error: unknown) => (error instanceof Error ? error.name : 'unknown')
        );

        expect(outcome).toBe('AppActionConflictError');
        expect(savedParameters()).toEqual(before);
        expect(captureUndoHistory().past).toEqual([]);
    });

    it.each([
        {
            moved: 'Threshold',
            writes: [{ paramId: 'threshold', value: -10 }],
            restored: [50, -10, 4],
            turned: [90, -10, 2 + 6 * 0.9],
        },
        { moved: 'Ratio', writes: [{ paramId: 'ratio', value: 3 }], restored: [50, -18, 3], turned: [90, -36.5, 3] },
        {
            moved: 'Threshold and Ratio',
            writes: [
                { paramId: 'threshold', value: -10 },
                { paramId: 'ratio', value: 3 },
            ],
            restored: [50, -10, 3],
            turned: [90, -10, 3],
        },
    ])('undoes and redoes around another writer who moved $moved', async ({ writes, restored, turned }) => {
        placeGluten();
        const attack = savedParameters().attack!;
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'attack', value: 25 },
        });
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'amount', value: 90 },
        });
        for (const { paramId, value } of writes) {
            setDeviceParameter(DEVICE_ID, paramId, value);
        }

        await expectStep(undo, restored, 25);
        await expectStep(undo, restored, attack);
        await expectStep(redo, restored, 25);
        await expectStep(redo, turned, 25);

        expect(new Map(engineWrites).get('attack')).toBe(25);
    });

    it('undoes a group around another writer who moved Threshold', async () => {
        placeGluten();
        const attack = savedParameters().attack!;
        await commitGroup([AMOUNT_90, { paramId: 'attack', value: 25 }]);
        setDeviceParameter(DEVICE_ID, 'threshold', -10);

        await expectStep(undo, [50, -10, 4], attack);
        await expectStep(redo, [90, -10, 2 + 6 * 0.9], 25);

        expect(new Map(engineWrites).get('attack')).toBe(25);
    });

    it('refuses an undo when another writer moved Amount itself', async () => {
        placeGluten();
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'amount', value: 90 },
        });
        setDeviceParameter(DEVICE_ID, 'amount', 30);
        const moved = savedParameters();

        await undo();

        expect(savedParameters()).toEqual(moved);
    });

    it.each<{
        drag: string;
        saved: Record<string, number>;
        away: number;
        back: number;
        final: number[];
        first: number[];
    }>([
        {
            drag: 'the saved Amount',
            saved: { amount: 80, threshold: -12, ratio: 3 },
            away: 90,
            back: 80,
            final: [80, -33, 2 + 6 * 0.8],
            first: [90, -36.5, 2 + 6 * 0.9],
        },
        {
            drag: 'the unsaved default',
            saved: { threshold: -12, ratio: 3 },
            away: 20,
            back: 50,
            final: [50, -22.5, 5],
            first: [20, -12, 2 + 6 * 0.2],
        },
    ])(
        'saves a second drag back to $drag made while the first is saving',
        async ({ saved, away, back, final, first }) => {
            placeSaved(saved);
            const release = await holdSaving();

            setGlutenParamWithAudio(DEVICE_ID, 'amount', away, true);
            setGlutenParamWithAudio(DEVICE_ID, 'amount', away);
            setGlutenParamWithAudio(DEVICE_ID, 'amount', back, true);
            setGlutenParamWithAudio(DEVICE_ID, 'amount', back);
            expect(savedParameters()).toEqual(saved);
            await release();
            await settleActions();

            expect(savedSettings()).toEqual(final);
            await undo();
            expect(savedSettings()).toEqual(first);
            await undo();
            expect(savedParameters()).toEqual(saved);
        }
    );

    it('replays a pinned Amount action through undo and redo after saving and reopening', async () => {
        const saved = { threshold: -12, ratio: 3 };
        const pins = {
            threshold: { value: -12, expectedValue: -12 },
            ratio: { value: 3, expectedValue: 3 },
        };
        const pinned = await emitRestingAmountPin(saved);
        if (pinned.action.type !== 'setDeviceParameter') {
            throw new Error('Expected the bridge resting release to set a device parameter');
        }
        expect(pinned.action.payload.paramId).toBe('amount');
        expect(pinned.action.payload.value).toBe(50);
        expect(pinned.action.payload.expectedDeviceType).toBe('gluten');
        expect(pinned.action.payload.linkedValues).toEqual(pins);
        expect(pinned.inverseAction?.type).toBe('setDeviceParameter');
        if (pinned.inverseAction?.type === 'setDeviceParameter') {
            expect(pinned.inverseAction.payload.expectedDeviceType).toBe('gluten');
            expect(pinned.inverseAction.payload.linkedValues).toEqual(pins);
        }
        expect(pinned.redoAction?.type).toBe('setDeviceParameter');
        if (pinned.redoAction?.type === 'setDeviceParameter') {
            expect(pinned.redoAction.payload.expectedDeviceType).toBe('gluten');
            expect(pinned.redoAction.payload.linkedValues).toEqual(pins);
        }

        saveAndReopen();
        resetGlutenForProject();
        hydrateGlutenPatchFromProject(DEVICE_ID);
        expect(savedParameters()).toEqual({ amount: 50, threshold: -12, ratio: 3 });
        expect(panelSettings()).toEqual([50, -12, 3]);
        expect(captureUndoHistory().past.map((entry) => entry.id)).toEqual([pinned.id]);

        engineWrites.length = 0;
        await undo();
        hydrateGlutenPatchFromProject(DEVICE_ID);
        expect(savedParameters()).toEqual(saved);
        expect(panelSettings()).toEqual([50, -12, 3]);
        expect(['amount', 'threshold', 'ratio'].map((paramId) => new Map(engineWrites).get(paramId))).toEqual([
            50,
            -12,
            3,
        ]);

        engineWrites.length = 0;
        await redo();
        hydrateGlutenPatchFromProject(DEVICE_ID);
        expect(savedParameters()).toEqual({ amount: 50, threshold: -12, ratio: 3 });
        expect(panelSettings()).toEqual([50, -12, 3]);
        expect(['amount', 'threshold', 'ratio'].map((paramId) => new Map(engineWrites).get(paramId))).toEqual([
            50,
            -12,
            3,
        ]);
    });

    it('replays unsaved target pins through undo and redo after saving and reopening', async () => {
        const pins = {
            threshold: { value: null, expectedValue: null },
            ratio: { value: null, expectedValue: null },
        };
        const pinned = await emitRestingAmountPin({});
        if (pinned.action.type !== 'setDeviceParameter') {
            throw new Error('Expected the bridge resting release to set a device parameter');
        }
        expect(pinned.action.payload.paramId).toBe('amount');
        expect(pinned.action.payload.value).toBe(50);
        expect(pinned.action.payload.expectedDeviceType).toBe('gluten');
        expect(pinned.action.payload.linkedValues).toEqual(pins);
        expect(pinned.inverseAction?.type).toBe('setDeviceParameter');
        if (pinned.inverseAction?.type === 'setDeviceParameter') {
            expect(pinned.inverseAction.payload.expectedDeviceType).toBe('gluten');
            expect(pinned.inverseAction.payload.linkedValues).toEqual(pins);
        }
        expect(pinned.redoAction?.type).toBe('setDeviceParameter');
        if (pinned.redoAction?.type === 'setDeviceParameter') {
            expect(pinned.redoAction.payload.expectedDeviceType).toBe('gluten');
            expect(pinned.redoAction.payload.linkedValues).toEqual(pins);
        }

        saveAndReopen();
        resetGlutenForProject();
        hydrateGlutenPatchFromProject(DEVICE_ID);
        expect(savedParameters()).toEqual({ amount: 50 });
        expect(panelSettings()).toEqual([50, -22.5, 5]);
        expect(captureUndoHistory().past.map((entry) => entry.id)).toEqual([pinned.id]);

        const defaults = [DEFAULT_PATCH.amount, DEFAULT_PATCH.threshold, DEFAULT_PATCH.ratio];
        engineWrites.length = 0;
        await undo();
        hydrateGlutenPatchFromProject(DEVICE_ID);
        expect(savedParameters()).toEqual({});
        expect(panelSettings()).toEqual(defaults);
        expect(['amount', 'threshold', 'ratio'].map((paramId) => new Map(engineWrites).get(paramId))).toEqual(defaults);

        engineWrites.length = 0;
        await redo();
        hydrateGlutenPatchFromProject(DEVICE_ID);
        expect(savedParameters()).toEqual({ amount: 50 });
        expect(panelSettings()).toEqual([50, -22.5, 5]);
        expect(['amount', 'threshold', 'ratio'].map((paramId) => new Map(engineWrites).get(paramId))).toEqual([
            50,
            -22.5,
            5,
        ]);
    });

    it.each(['5', '[]', '"threshold"', 'null'])('refuses a write whose linked values are %s', async (json) => {
        placeGluten();
        const before = savedParameters();

        const outcome = await executeAppAction({
            type: 'setDeviceParameter',
            payload: {
                deviceId: DEVICE_ID,
                paramId: 'amount',
                value: 90,
                expectedDeviceType: 'gluten',
                linkedValues: JSON.parse(json),
            },
        }).then(
            () => 'executed',
            (error: unknown) => (error instanceof Error ? error.name : 'unknown')
        );

        expect(outcome).toBe('AppActionConflictError');
        expect(savedParameters()).toEqual(before);
    });

    // Picking a preset needs an activated project, which no other case here has.
    describe('undoing a factory preset', () => {
        beforeEach(async () => {
            setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => {} });
            const transition = runProjectLoadTransaction();
            expect(await transition.prepare()).toBe(true);
            expect(transition.activate()).toBe(true);
        });

        afterEach(async () => {
            // A prepared replacement that never activates withdraws edit authority again.
            await runProjectLoadTransaction().prepare();
        });

        it.each<{ name: string; saved: Record<string, number>; played: number[] }>([
            { name: 'only an Amount', saved: { amount: 90 }, played: [90, -36.5, 2 + 6 * 0.9] },
            {
                name: 'its own Threshold and Ratio',
                saved: { amount: 90, threshold: -10, ratio: 3 },
                played: [90, -10, 3],
            },
            { name: 'no settings', saved: {}, played: [50, -18, 4] },
        ])('plays and shows a song saving $name after a preset is undone', async ({ saved, played }) => {
            placeSaved(saved);
            const opened = renderRmsDb(replayedNow());
            await selectGlutenFactoryPreset(DEVICE_ID, 'glue-gentle');
            expect(savedParameters().threshold).toBe(-12);
            engineWrites.length = 0;

            await undo();

            expect(savedParameters()).toEqual(saved);
            const held = new Map(engineWrites);
            expect(['amount', 'threshold', 'ratio'].map((paramId) => held.get(paramId))).toEqual(played);
            expect(panelSettings()).toEqual(played);
            expect(renderRmsDb(engineWrites)).toBeCloseTo(opened, 6);
        });
    });
});
