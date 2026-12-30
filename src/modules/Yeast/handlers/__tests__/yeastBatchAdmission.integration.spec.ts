import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { assignGrooveTemplate, getScopedGrooveConsumerId } from '#/modules/MIDI/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type YeastArpStepSnapshot } from '../../events/yeastAppActions';
import { decodeArpPatternParams } from '../../models/ArpPattern';
import { PROCESSOR_PARAM_DEFAULTS } from '../../models/ProcessorCatalog';
import { readYeastRack, setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';
import { YEAST_GROOVE_OWNER_ID } from '../../useCases/getYeastGrooveAssignment';
import { reorderYeastProcessor } from '../../useCases/reorderYeastProcessor';
import { setYeastArpPattern } from '../../useCases/setYeastArpPattern';
import { setYeastProcessorBypass } from '../../useCases/setYeastProcessorBypass';
import { setYeastProcessorParam } from '../../useCases/setYeastProcessorParam';
import { handleAddYeastProcessor } from '../addYeastProcessor';
import { handleRemoveYeastProcessor } from '../removeYeastProcessor';

/*
 * The outcome table of a Yeast processor edit (setYeastProcessorParam, setYeastProcessorBypass,
 * reorderYeastProcessor, setYeastArpPattern). Each describe block below is one column of the table and every row
 * is one cell:
 *
 * - a single action: admitted, and its undo and redo restore each end state exactly;
 * - an undo or redo after a peer changed the field the leg writes: refused as a conflict, the peer's value kept;
 * - a batch of the same action type: admitted, exact;
 * - a batch of different edits of one processor: admitted exact when they write different fields, refused with
 *   nothing written when they write the same field through two routes or add or remove the processor;
 * - a batch on different processors: admitted, exact;
 * - each batch cell runs atomic (compensation required, one undo group) and plain (one undo entry per action).
 */

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(async () => {}),
    getYeastRuntimeStatus: () => 'ready',
    getYeastRuntimeError: () => undefined,
}));

type RootDocument = { yeast?: unknown };
const DEVICE_ID = 'yeast-device';
const PROCESSOR_IDS = ['arp-1', 'arp-2', 'arp-3'];
/** Not the default velocity, so the sparse pattern encoding stores `pattern_0_velocity` and a key edit has a value to restore. */
const SEED_VELOCITY = 99;

const ATOMIC_OPTIONS = {
    source: 'prompt',
    requireCompensation: true,
    groupId: 'yeast-batch',
    groupLabel: 'Yeast batch',
} as const;
const PLAIN_OPTIONS = { source: 'prompt' } as const;
const MODES = [
    { mode: 'atomic', options: ATOMIC_OPTIONS, undoUnits: () => 1 },
    { mode: 'plain', options: PLAIN_OPTIONS, undoUnits: (batch: readonly AppAction[]) => batch.length },
] as const;

function processor(id: string) {
    const found = readYeastRack(DEVICE_ID).processors.find((entry) => entry.id === id);
    if (!found) {
        throw new Error(`Expected processor ${id}`);
    }
    return found;
}

function patternWithVelocity(velocity: number): YeastArpStepSnapshot[] {
    return decodeArpPatternParams(PROCESSOR_PARAM_DEFAULTS.arpeggiator).map((step, index) =>
        index === 0 ? { ...step, velocity } : step
    );
}

const order = () => readYeastRack(DEVICE_ID).processors.map((entry) => entry.id);
const snapshotRack = () => structuredClone(readYeastRack(DEVICE_ID));
const pastLength = () => undoHistoryStore.value?.past.length ?? 0;

const setParam = (processorId: string, paramId: string, value: number): AppAction => ({
    type: 'setYeastProcessorParam',
    payload: { processorId, paramId, value },
});
const setGuardedParam = (processorId: string, paramId: string, value: number, expectedValue: number): AppAction => ({
    type: 'setYeastProcessorParam',
    payload: { processorId, paramId, value, expectedValue },
});
const setBypass = (processorId: string, bypassed: boolean): AppAction => ({
    type: 'setYeastProcessorBypass',
    payload: { processorId, bypassed, expectedBypassed: !bypassed },
});
const reorder = (processorId: string, toIndex: number, expectedOrder: readonly string[]): AppAction => ({
    type: 'reorderYeastProcessor',
    payload: { processorId, toIndex, expectedOrder },
});
const setPattern = (processorId: string, velocity: number): AppAction => ({
    type: 'setYeastArpPattern',
    payload: { processorId, steps: patternWithVelocity(velocity) },
});
const removeProcessor = (processorId: string): AppAction => ({
    type: 'removeYeastProcessor',
    payload: {
        processorId,
        expectedProcessor: structuredClone(processor(processorId)),
        expectedIndex: order().indexOf(processorId),
    },
});
const addTrack = (): AppAction => ({
    type: 'addTrack',
    payload: { id: 'extra-track', kind: 'midi', select: false },
});
const addProcessor = (processorId: string): AppAction => ({
    type: 'addYeastProcessor',
    payload: { processorId, type: 'arpeggiator', name: 'Arpeggiator' },
});

/** A batch is built after seeding, because some actions snapshot the live rack. */
type Row = { name: string; batch: () => AppAction[] };

const SINGLE_ROWS: Row[] = [
    { name: 'setYeastProcessorParam', batch: () => [setParam('arp-1', 'gate', 0.5)] },
    { name: 'setYeastProcessorParam of an arp pattern key', batch: () => [setParam('arp-1', 'pattern_len', 4)] },
    { name: 'setYeastProcessorBypass', batch: () => [setBypass('arp-1', true)] },
    { name: 'reorderYeastProcessor', batch: () => [reorder('arp-1', 2, PROCESSOR_IDS)] },
    { name: 'setYeastArpPattern', batch: () => [setPattern('arp-1', 40)] },
];

/** The same action on the same target, and different actions or targets that write different fields. */
const EXACT_BATCH_ROWS: Row[] = [
    {
        name: 'the same parameter of one processor twice',
        batch: () => [setParam('arp-1', 'gate', 0.5), setParam('arp-1', 'gate', 0.6)],
    },
    {
        name: 'two parameters of one processor',
        batch: () => [setParam('arp-1', 'gate', 0.5), setParam('arp-1', 'swing', 0.2)],
    },
    {
        name: 'two keys of one arp pattern',
        batch: () => [setParam('arp-1', 'pattern_len', 4), setParam('arp-1', 'pattern_0_velocity', 60)],
    },
    {
        name: 'the bypass of one processor twice',
        batch: () => [setBypass('arp-1', true), setBypass('arp-1', false), setBypass('arp-1', true)],
    },
    {
        name: 'the order twice',
        batch: () => [reorder('arp-1', 2, PROCESSOR_IDS), reorder('arp-1', 1, ['arp-2', 'arp-3', 'arp-1'])],
    },
    {
        name: 'the order of two different processors',
        batch: () => [reorder('arp-1', 2, PROCESSOR_IDS), reorder('arp-3', 0, ['arp-2', 'arp-3', 'arp-1'])],
    },
    {
        name: 'the arp pattern of one processor twice',
        batch: () => [setPattern('arp-1', 40), setPattern('arp-1', 60)],
    },
    {
        name: 'a parameter and the bypass of one processor',
        batch: () => [setParam('arp-1', 'gate', 0.5), setBypass('arp-1', true)],
    },
    {
        name: 'a parameter outside the pattern and the arp pattern of one processor',
        batch: () => [setParam('arp-1', 'gate', 0.5), setPattern('arp-1', 40)],
    },
    {
        name: 'the arp pattern and a parameter outside it of one processor',
        batch: () => [setPattern('arp-1', 40), setParam('arp-1', 'gate', 0.5)],
    },
    {
        name: 'the bypass and the arp pattern of one processor',
        batch: () => [setBypass('arp-1', true), setPattern('arp-1', 40)],
    },
    {
        name: 'the order and a parameter of one processor',
        batch: () => [reorder('arp-1', 2, PROCESSOR_IDS), setParam('arp-1', 'gate', 0.5)],
    },
    {
        name: 'the bypass and the order of one processor',
        batch: () => [setBypass('arp-1', true), reorder('arp-1', 2, PROCESSOR_IDS)],
    },
    {
        name: 'the order and the arp pattern of one processor',
        batch: () => [reorder('arp-1', 2, PROCESSOR_IDS), setPattern('arp-1', 40)],
    },
    {
        name: 'a parameter of two processors',
        batch: () => [setParam('arp-1', 'gate', 0.5), setParam('arp-2', 'gate', 0.6)],
    },
    {
        name: 'the arp pattern of two processors',
        batch: () => [setPattern('arp-1', 40), setPattern('arp-2', 60)],
    },
    {
        name: 'the bypass of two processors',
        batch: () => [setBypass('arp-1', true), setBypass('arp-2', true)],
    },
    {
        name: 'the arp pattern key of one processor and the arp pattern of another',
        batch: () => [setParam('arp-1', 'pattern_len', 4), setPattern('arp-2', 40)],
    },
    {
        name: 'the order and a parameter of another processor',
        batch: () => [reorder('arp-1', 2, PROCESSOR_IDS), setParam('arp-2', 'gate', 0.5)],
    },
];

/** Batches whose grouped undo could not restore each end state, so they are refused before anything is written. */
const REFUSED_BATCH_ROWS: Row[] = [
    {
        name: 'an arp pattern key then the arp pattern of the same processor',
        batch: () => [setParam('arp-1', 'pattern_len', 4), setPattern('arp-1', 40)],
    },
    {
        name: 'the arp pattern then an arp pattern key of the same processor',
        batch: () => [setPattern('arp-1', 40), setParam('arp-1', 'pattern_len', 4)],
    },
    {
        name: 'a parameter after the removal of its processor',
        batch: () => [removeProcessor('arp-1'), setParam('arp-1', 'gate', 0.5)],
    },
    {
        name: 'a parameter before the removal of its processor',
        batch: () => [setParam('arp-1', 'gate', 0.5), removeProcessor('arp-1')],
    },
    {
        name: 'the bypass before the removal of its processor',
        batch: () => [setBypass('arp-1', true), removeProcessor('arp-1')],
    },
    {
        name: 'the arp pattern before the removal of its processor',
        batch: () => [setPattern('arp-1', 40), removeProcessor('arp-1')],
    },
    {
        name: 'the order before the removal of another processor',
        batch: () => [reorder('arp-1', 2, PROCESSOR_IDS), removeProcessor('arp-3')],
    },
    {
        name: 'the order after the addition of a processor',
        batch: () => [addProcessor('arp-4'), reorder('arp-1', 2, PROCESSOR_IDS)],
    },
    // A track addition is rack-wide and is no Yeast edit, so only the edit's own admission call can refuse these.
    {
        name: 'a parameter beside a track addition',
        batch: () => [setParam('arp-1', 'gate', 0.5), addTrack()],
    },
    {
        name: 'the bypass beside a track addition',
        batch: () => [setBypass('arp-1', true), addTrack()],
    },
    {
        name: 'the order beside a track addition',
        batch: () => [reorder('arp-1', 2, PROCESSOR_IDS), addTrack()],
    },
    {
        name: 'the arp pattern beside a track addition',
        batch: () => [setPattern('arp-1', 40), addTrack()],
    },
    {
        name: 'a parameter the processor never held',
        batch: () => [setParam('arp-1', 'ghost_param', 1), setParam('arp-2', 'gate', 0.5)],
    },
    {
        name: 'a move of a processor the rack does not hold',
        batch: () => [reorder('ghost', 1, PROCESSOR_IDS), setParam('arp-1', 'gate', 0.5)],
    },
    {
        name: 'a move past the end of the rack',
        batch: () => [reorder('arp-1', 9, PROCESSOR_IDS), setParam('arp-1', 'gate', 0.5)],
    },
    {
        name: 'a parameter guard a peer already invalidated',
        batch: () => [setGuardedParam('arp-1', 'gate', 0.5, 0.123), setParam('arp-2', 'gate', 0.5)],
    },
    {
        name: 'an added arpeggiator followed by an invalid parameter id',
        batch: () => [addProcessor('arp-4'), setParam('arp-4', 'ghost_param', 1)],
    },
    {
        name: 'an added non-arpeggiator followed by a parameter edit',
        batch: () => [
            {
                type: 'addYeastProcessor',
                payload: { processorId: 'chord-1', type: 'chord', name: 'Chord' },
            },
            setParam('chord-1', 'gate', 0.5),
        ],
    },
];

/** One peer edit of the field a single action writes, and what the leg restores. */
type PeerCase = {
    name: string;
    action: () => AppAction;
    read: () => unknown;
    peer: () => Promise<unknown>;
    peerValue: unknown;
    /** The peer edit after the undo, when the value that differs from the redo's expected state is not `peer`'s. */
    redoPeer?: () => Promise<unknown>;
    redoPeerValue?: unknown;
    /** The undo leg's payload key that carries its expected state. */
    expectedKey: 'expectedValue' | 'expectedBypassed' | 'expectedOrder' | 'expectedSteps';
    type: 'setYeastProcessorParam' | 'setYeastProcessorBypass' | 'reorderYeastProcessor' | 'setYeastArpPattern';
};

const PEER_CASES: PeerCase[] = [
    {
        name: 'setYeastProcessorParam',
        type: 'setYeastProcessorParam',
        action: () => setParam('arp-1', 'pattern_len', 4),
        read: () => processor('arp-1').params?.pattern_len,
        peer: () => setYeastProcessorParam(null, 'arp-1', { name: 'pattern_len', value: 5 }),
        peerValue: 5,
        expectedKey: 'expectedValue',
    },
    {
        name: 'setYeastArpPattern',
        type: 'setYeastArpPattern',
        action: () => setPattern('arp-1', 40),
        read: () => decodeArpPatternParams(processor('arp-1').params)[0]?.velocity,
        peer: () => setYeastArpPattern(null, 'arp-1', patternWithVelocity(90)),
        peerValue: 90,
        expectedKey: 'expectedSteps',
    },
    {
        name: 'reorderYeastProcessor',
        type: 'reorderYeastProcessor',
        action: () => reorder('arp-1', 2, PROCESSOR_IDS),
        read: order,
        peer: async () => reorderYeastProcessor(null, 1, 0),
        peerValue: ['arp-3', 'arp-2', 'arp-1'],
        // The same peer move after the undo has restored the rack to its seed order.
        redoPeerValue: ['arp-2', 'arp-1', 'arp-3'],
        expectedKey: 'expectedOrder',
    },
    {
        name: 'setYeastProcessorBypass',
        type: 'setYeastProcessorBypass',
        action: () => setBypass('arp-1', true),
        read: () => processor('arp-1').bypassed,
        peer: async () => setYeastProcessorBypass(null, 'arp-1', false),
        peerValue: false,
        // After the undo the flag is false, so only a peer writing true makes the redo stale.
        redoPeer: async () => setYeastProcessorBypass(null, 'arp-1', true),
        redoPeerValue: true,
        expectedKey: 'expectedBypassed',
    },
];

function registerHandlers(strip?: { type: PeerCase['type']; key: PeerCase['expectedKey'] }): void {
    clearHandlerRegistry();
    const maps = getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true });
    if (!strip) {
        registerProductionCommandHandlers(maps);
        return;
    }
    const wrapped = maps.map((map) => {
        const original = (map as Record<string, unknown>)[strip.type] as
            | {
                  describe: (action: AppAction, context?: unknown) => { inverseAction?: AppAction | null };
              }
            | undefined;
        if (!original) {
            return map;
        }
        return {
            ...map,
            [strip.type]: {
                ...original,
                describe: (action: AppAction, context?: unknown) => {
                    const description = original.describe(action, context);
                    const inverse = description.inverseAction;
                    if (!inverse) {
                        return description;
                    }
                    const payload = Object.fromEntries(
                        Object.entries(inverse.payload ?? {}).filter(([key]) => key !== strip.key)
                    );
                    return { ...description, inverseAction: { ...inverse, payload } };
                },
            },
        };
    });
    registerProductionCommandHandlers(wrapped);
}

describe('Yeast processor edit admission and replay', () => {
    let document: Doc<RootDocument>;
    const track: ReturnType<typeof createTrack> = {
        ...createTrack({
            id: 'midi-track',
            initialAlternativeId: 'alt-1',
            name: 'Track 1',
            kind: 'midi',
            withoutDefaultDevice: true,
        }),
        devices: [{ id: DEVICE_ID, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };

    async function seed(strip?: { type: PeerCase['type']; key: PeerCase['expectedKey'] }): Promise<void> {
        registerHandlers();
        for (const processorId of PROCESSOR_IDS) {
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { processorId, type: 'arpeggiator', name: 'Arpeggiator' },
            });
        }
        // Writing a pattern stores its length, so seed both patterns once: the exact-rack comparisons start from it.
        await setYeastArpPattern(null, 'arp-1', patternWithVelocity(SEED_VELOCITY));
        await setYeastArpPattern(null, 'arp-2', patternWithVelocity(SEED_VELOCITY));
        flushAutomergeStorageWrites();
        clearUndoHistory();
        if (strip) {
            registerHandlers(strip);
        }
    }

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        undoHistoryStore.set({ past: [], future: [] });
        document = from({});
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_ID);
    });

    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearUndoHistory();
        clearHandlerRegistry();
    });

    async function undoAll(units: number): Promise<void> {
        for (let step = 0; step < units; step += 1) {
            await undo();
        }
    }

    async function redoAll(units: number): Promise<void> {
        for (let step = 0; step < units; step += 1) {
            await redo();
        }
    }

    /** Runs the batch, then undoes and redoes it, and reports each rack the round trip passes through. */
    async function roundTrip(batch: AppAction[], mode: (typeof MODES)[number]) {
        const before = snapshotRack();
        const result = await executeAppActionBatch(batch, mode.options);
        const after = snapshotRack();
        const entries = pastLength();
        await undoAll(mode.undoUnits(batch));
        const afterUndo = snapshotRack();
        await redoAll(mode.undoUnits(batch));
        return {
            observed: { status: result.status, entries, afterUndo, afterRedo: snapshotRack() },
            expected: {
                status: 'committed',
                entries: batch.length,
                afterUndo: before,
                afterRedo: after,
            },
            changed: JSON.stringify(after) !== JSON.stringify(before),
        };
    }

    it('round-trips atomic add and guarded reorder', async () => {
        await seed();
        const before = snapshotRack();
        const historyBefore = pastLength();
        const add = await executeAppActionBatch(
            [
                {
                    type: 'addYeastProcessor',
                    payload: { deviceId: DEVICE_ID, processorId: 'new-arp', type: 'arpeggiator', name: 'New Arp' },
                },
            ],
            ATOMIC_OPTIONS
        );
        expect(add.status).toBe('committed');
        const added = snapshotRack();
        expect(pastLength()).toBe(historyBefore + 1);
        await undo();
        expect(snapshotRack()).toEqual(before);
        await redo();
        expect(snapshotRack()).toEqual(added);
        await undo();
        clearUndoHistory();

        const reorder = await executeAppActionBatch(
            [
                {
                    type: 'reorderYeastProcessor',
                    payload: { deviceId: DEVICE_ID, processorId: 'arp-1', toIndex: 2, expectedOrder: PROCESSOR_IDS },
                },
            ],
            ATOMIC_OPTIONS
        );
        expect(reorder.status).toBe('committed');
        const reordered = snapshotRack();
        expect(order()).toEqual(['arp-2', 'arp-3', 'arp-1']);
        await undo();
        expect(snapshotRack()).toEqual(before);
        await redo();
        expect(snapshotRack()).toEqual(reordered);
    });

    it('round-trips an atomic remove with guarded restore', async () => {
        await seed();
        const before = snapshotRack();
        const historyBefore = pastLength();
        const result = await executeAppActionBatch(
            [
                {
                    type: 'removeYeastProcessor',
                    payload: {
                        deviceId: DEVICE_ID,
                        processorId: 'arp-1',
                        expectedProcessor: structuredClone(processor('arp-1')),
                        expectedIndex: 0,
                    },
                },
            ],
            ATOMIC_OPTIONS
        );
        expect(result.status).toBe('committed');
        const removed = snapshotRack();
        expect(pastLength()).toBe(historyBefore + 1);
        await undo();
        expect(snapshotRack()).toEqual(before);
        await redo();
        expect(snapshotRack()).toEqual(removed);
    });

    it('requires the exact prepared opposite action and unchanged structural preimage', async () => {
        await seed();
        const add = {
            type: 'addYeastProcessor',
            payload: { deviceId: DEVICE_ID, processorId: 'new-arp', type: 'arpeggiator', name: 'New Arp' },
        } as const;
        expect(handleAddYeastProcessor.canReapplyAfterDivergence?.(add, { actions: [add], actionIndex: 0 })).toBe(
            false
        );
        const described = handleAddYeastProcessor.describe(add, { actions: [add], actionIndex: 0 });
        const inverse = described.inverseAction;
        if (inverse?.type !== 'removeYeastProcessor') {
            throw new Error('Expected remove inverse');
        }
        expect(
            handleRemoveYeastProcessor.canReapplyAfterDivergence?.(inverse, { actions: [add, inverse], actionIndex: 1 })
        ).toBe(true);
        expect(
            handleRemoveYeastProcessor.canReapplyAfterDivergence?.(structuredClone(inverse), {
                actions: [add, inverse],
                actionIndex: 1,
            })
        ).toBe(false);
        expect(
            handleRemoveYeastProcessor.canReapplyAfterDivergence?.(inverse, {
                actions: [setBypass('arp-1', true), inverse],
                actionIndex: 1,
            })
        ).toBe(false);
        const expectedDevice = inverse.payload.deviceId;
        inverse.payload.deviceId = 'wrong-device';
        expect(
            handleRemoveYeastProcessor.canReapplyAfterDivergence?.(inverse, { actions: [add, inverse], actionIndex: 1 })
        ).toBe(false);
        inverse.payload.deviceId = expectedDevice;
        const expectedIndex = inverse.payload.expectedIndex;
        inverse.payload.expectedIndex += 1;
        expect(
            handleRemoveYeastProcessor.canReapplyAfterDivergence?.(inverse, { actions: [add, inverse], actionIndex: 1 })
        ).toBe(false);
        inverse.payload.expectedIndex = expectedIndex;
        const expectedProcessor = inverse.payload.expectedProcessor;
        inverse.payload.expectedProcessor = { ...expectedProcessor, name: 'wrong snapshot' };
        expect(
            handleRemoveYeastProcessor.canReapplyAfterDivergence?.(inverse, { actions: [add, inverse], actionIndex: 1 })
        ).toBe(false);
        inverse.payload.expectedProcessor = expectedProcessor;
        await executeAppAction(add);
        expect(
            handleRemoveYeastProcessor.canReapplyAfterDivergence?.(inverse, { actions: [add, inverse], actionIndex: 1 })
        ).toBe(false);
    });

    it('refuses stale removal indexes and duplicate processor identities before writing', async () => {
        await seed();
        const before = snapshotRack();
        const stale: AppAction = {
            type: 'removeYeastProcessor',
            payload: {
                deviceId: DEVICE_ID,
                processorId: 'arp-1',
                expectedProcessor: structuredClone(processor('arp-1')),
                expectedIndex: 1,
            },
        };
        expect((await executeAppActionBatch([stale], ATOMIC_OPTIONS)).status).toBe('rejected');
        expect(snapshotRack()).toEqual(before);
        const state = yeastStore.value;
        if (!state) {
            throw new Error('Expected rack');
        }
        yeastStore.set({ ...state, processors: [...state.processors, structuredClone(processor('arp-1'))] });
        const duplicated = snapshotRack();
        const duplicate: AppAction = {
            type: 'removeYeastProcessor',
            payload: {
                deviceId: DEVICE_ID,
                processorId: 'arp-1',
                expectedProcessor: structuredClone(processor('arp-1')),
                expectedIndex: 0,
            },
        };
        expect((await executeAppActionBatch([duplicate], ATOMIC_OPTIONS)).status).toBe('rejected');
        expect(snapshotRack()).toEqual(duplicated);
        expect(pastLength()).toBe(0);
    });

    it.each(['bypass', 'pattern'] as const)('round-trips a plain add followed by %s', async (kind) => {
        await seed();
        const before = snapshotRack();
        const add: AppAction = {
            type: 'addYeastProcessor',
            payload: { deviceId: DEVICE_ID, processorId: 'new-arp', type: 'arpeggiator', name: 'New Arp' },
        };
        let edit: AppAction;
        if (kind === 'bypass') {
            edit = {
                type: 'setYeastProcessorBypass',
                payload: { deviceId: DEVICE_ID, processorId: 'new-arp', bypassed: true, expectedBypassed: false },
            };
        } else {
            edit = {
                type: 'setYeastArpPattern',
                payload: {
                    deviceId: DEVICE_ID,
                    processorId: 'new-arp',
                    steps: patternWithVelocity(40),
                    expectedSteps: decodeArpPatternParams(PROCESSOR_PARAM_DEFAULTS.arpeggiator),
                },
            };
        }
        const result = await executeAppActionBatch([add, edit], PLAIN_OPTIONS);
        expect(result.status).toBe('committed');
        const after = snapshotRack();
        const created = processor('new-arp');
        expect(created.bypassed).toBe(kind === 'bypass');
        let expectedSteps = decodeArpPatternParams(PROCESSOR_PARAM_DEFAULTS.arpeggiator);
        if (kind === 'pattern') {
            expectedSteps = patternWithVelocity(40);
        }
        expect(decodeArpPatternParams(created.params)).toEqual(expectedSteps);
        await undoAll(2);
        expect(snapshotRack()).toEqual(before);
        await redoAll(2);
        expect(snapshotRack()).toEqual(after);
    });

    it.each(['bypass', 'pattern'] as const)('plans repeated %s edits after a plain add', async (kind) => {
        await seed();
        const before = snapshotRack();
        const address = { deviceId: DEVICE_ID, processorId: 'new-arp' };
        const initialSteps = decodeArpPatternParams(PROCESSOR_PARAM_DEFAULTS.arpeggiator);
        let edits: AppAction[];
        if (kind === 'bypass') {
            edits = [
                { type: 'setYeastProcessorBypass', payload: { ...address, bypassed: true, expectedBypassed: false } },
                { type: 'setYeastProcessorBypass', payload: { ...address, bypassed: false, expectedBypassed: true } },
            ];
        } else {
            edits = [
                {
                    type: 'setYeastArpPattern',
                    payload: { ...address, steps: patternWithVelocity(40), expectedSteps: initialSteps },
                },
                {
                    type: 'setYeastArpPattern',
                    payload: { ...address, steps: patternWithVelocity(60), expectedSteps: patternWithVelocity(40) },
                },
            ];
        }
        const result = await executeAppActionBatch(
            [
                { type: 'addYeastProcessor', payload: { ...address, type: 'arpeggiator', name: 'New Arp' } },
                ...edits,
            ],
            PLAIN_OPTIONS
        );
        expect(result.status).toBe('committed');
        const after = snapshotRack();
        expect(processor('new-arp').bypassed).toBe(false);
        let expectedSteps = initialSteps;
        if (kind === 'pattern') {
            expectedSteps = patternWithVelocity(60);
        }
        expect(decodeArpPatternParams(processor('new-arp').params)).toEqual(expectedSteps);
        await undoAll(3);
        expect(snapshotRack()).toEqual(before);
        await redoAll(3);
        expect(snapshotRack()).toEqual(after);
    });

    it.each(['wrong rack', 'wrong type', 'missing', 'guard'] as const)(
        'refuses a plain add and pattern edit with %s',
        async (failure) => {
            await seed();
            const before = snapshotRack();
            let processorType: 'chord' | 'arpeggiator' = 'arpeggiator';
            let deviceId = DEVICE_ID;
            let processorId = 'new-processor';
            let expectedParams = PROCESSOR_PARAM_DEFAULTS.arpeggiator;
            if (failure === 'wrong type') {
                processorType = 'chord';
            }
            if (failure === 'wrong rack') {
                deviceId = 'absent-device';
            }
            if (failure === 'missing') {
                processorId = 'missing';
            }
            if (failure === 'guard') {
                expectedParams = { ...expectedParams, pattern_len: 1 };
            }
            const add: AppAction = {
                type: 'addYeastProcessor',
                payload: {
                    deviceId: DEVICE_ID,
                    processorId: 'new-processor',
                    type: processorType,
                    name: 'New processor',
                },
            };
            const edit: AppAction = {
                type: 'setYeastArpPattern',
                payload: {
                    deviceId,
                    processorId,
                    steps: patternWithVelocity(40),
                    expectedSteps: decodeArpPatternParams(expectedParams),
                },
            };
            expect((await executeAppActionBatch([add, edit], PLAIN_OPTIONS)).status).toBe('conflicted');
            expect(snapshotRack()).toEqual(before);
            expect(pastLength()).toBe(0);
        }
    );

    it.each(['bypass', 'pattern'] as const)('refuses an atomic add followed by %s', async (kind) => {
        await seed();
        const before = snapshotRack();
        let edit: AppAction;
        if (kind === 'bypass') {
            edit = {
                type: 'setYeastProcessorBypass',
                payload: { deviceId: DEVICE_ID, processorId: 'new-arp', bypassed: true, expectedBypassed: false },
            };
        } else {
            edit = {
                type: 'setYeastArpPattern',
                payload: { deviceId: DEVICE_ID, processorId: 'new-arp', steps: patternWithVelocity(40) },
            };
        }
        const result = await executeAppActionBatch(
            [
                {
                    type: 'addYeastProcessor',
                    payload: { deviceId: DEVICE_ID, processorId: 'new-arp', type: 'arpeggiator', name: 'New Arp' },
                },
                edit,
            ],
            ATOMIC_OPTIONS
        );
        expect(result.status).toBe('rejected');
        expect(snapshotRack()).toEqual(before);
        expect(pastLength()).toBe(0);
    });

    it('refuses an atomic add followed by a parameter edit of the new processor', async () => {
        await seed();
        const before = snapshotRack();
        const defaultGate = PROCESSOR_PARAM_DEFAULTS.arpeggiator.gate;
        if (defaultGate === undefined) {
            throw new Error('Expected arpeggiator gate default');
        }
        const result = await executeAppActionBatch(
            [
                {
                    type: 'addYeastProcessor',
                    payload: { deviceId: DEVICE_ID, processorId: 'new-arp', type: 'arpeggiator', name: 'New Arp' },
                },
                {
                    type: 'setYeastProcessorParam',
                    payload: {
                        deviceId: DEVICE_ID,
                        processorId: 'new-arp',
                        paramId: 'gate',
                        value: 0.5,
                        expectedValue: defaultGate,
                    },
                },
            ],
            ATOMIC_OPTIONS
        );
        expect(result.status).toBe('rejected');
        expect(snapshotRack()).toEqual(before);
        expect(pastLength()).toBe(0);
    });

    it('admits a guarded ordinary track change beside an atomic add', async () => {
        fillAudioEngineToken();
        await seed();
        const currentGain = trackStore.value?.tracks[0]?.gain;
        if (currentGain === undefined) {
            throw new Error('Expected track gain');
        }
        const result = await executeAppActionBatch(
            [
                {
                    type: 'addYeastProcessor',
                    payload: { deviceId: DEVICE_ID, processorId: 'new-arp', type: 'arpeggiator', name: 'New Arp' },
                },
                { type: 'setTrackGain', payload: { trackId: 'midi-track', gain: 0.5, expectedGain: currentGain } },
            ],
            ATOMIC_OPTIONS
        );
        expect(result.status).toBe('committed');
        expect(order()).toEqual([...PROCESSOR_IDS, 'new-arp']);
        expect(trackStore.value?.tracks[0]?.gain).toBe(0.5);
        await undo();
        expect(order()).toEqual(PROCESSOR_IDS);
        expect(trackStore.value?.tracks[0]?.gain).toBe(currentGain);
        await redo();
        expect(order()).toEqual([...PROCESSOR_IDS, 'new-arp']);
        expect(trackStore.value?.tracks[0]?.gain).toBe(0.5);
    });

    it('refuses a later rack-wide action before an atomic add writes', async () => {
        await seed();
        const before = snapshotRack();
        const result = await executeAppActionBatch(
            [
                {
                    type: 'addYeastProcessor',
                    payload: { deviceId: DEVICE_ID, processorId: 'new-arp', type: 'arpeggiator', name: 'New Arp' },
                },
                addTrack(),
            ],
            ATOMIC_OPTIONS
        );
        expect(result.status).toBe('rejected');
        expect(snapshotRack()).toEqual(before);
        expect(pastLength()).toBe(0);
    });

    describe('a single action', () => {
        describe.each(SINGLE_ROWS)('$name', ({ batch }) => {
            it.each(MODES)('commits as a $mode batch and undoes and redoes exactly', async (mode) => {
                await seed();

                const { observed, expected, changed } = await roundTrip(batch(), mode);

                expect(observed).toEqual(expected);
                expect(changed).toBe(true);
            });

            it('commits through executeAppAction and undoes and redoes exactly', async () => {
                await seed();
                const [action] = batch();
                if (!action) {
                    throw new Error('Expected an action');
                }
                const before = snapshotRack();

                await executeAppAction(action);
                const after = snapshotRack();
                await undo();
                const afterUndo = snapshotRack();
                await redo();

                expect({ afterUndo, afterRedo: snapshotRack() }).toEqual({ afterUndo: before, afterRedo: after });
                expect(after).not.toEqual(before);
            });
        });
    });

    describe('an undo or redo after a peer changed the field the leg writes', () => {
        describe.each(PEER_CASES)('$name', (guard) => {
            it('refuses the atomic undo and keeps the peer value', async () => {
                await seed();
                await executeAppActionBatch([guard.action()], ATOMIC_OPTIONS);
                await guard.peer();
                expect(guard.read()).toEqual(guard.peerValue);
                const pastBefore = pastLength();

                await undo();

                expect(guard.read()).toEqual(guard.peerValue);
                expect(pastLength()).toBe(pastBefore);
                expect(undoHistoryStore.value?.future).toHaveLength(0);
            });

            it('refuses the redo and keeps the peer value', async () => {
                await seed();
                await executeAppActionBatch([guard.action()], ATOMIC_OPTIONS);
                await undo();
                await (guard.redoPeer ?? guard.peer)();
                const peerState = guard.read();
                expect(peerState).toEqual(guard.redoPeerValue ?? guard.peerValue);
                const pastBefore = pastLength();
                const futureBefore = undoHistoryStore.value?.future.length;

                await redo();

                expect(guard.read()).toEqual(peerState);
                expect(pastLength()).toBe(pastBefore);
                expect(undoHistoryStore.value?.future).toHaveLength(futureBefore ?? 0);
            });

            it('stays refused in an atomic batch when the recorded inverse carries no expected state', async () => {
                await seed({ type: guard.type, key: guard.expectedKey });
                const prior = snapshotRack();

                const result = await executeAppActionBatch([guard.action()], ATOMIC_OPTIONS);

                expect(result).toMatchObject({
                    status: 'rejected',
                    reason: `Action compensation is not guarded inside an atomic batch: ${guard.type}`,
                });
                expect(snapshotRack()).toEqual(prior);
            });
        });

        it('refuses the whole grouped undo and restores nothing when a peer changed one of two targets', async () => {
            await seed();
            await executeAppActionBatch(
                [setParam('arp-1', 'pattern_len', 4), setBypass('arp-2', true)],
                ATOMIC_OPTIONS
            );
            await setYeastProcessorParam(null, 'arp-1', { name: 'pattern_len', value: 5 });
            const peerRack = snapshotRack();

            await undo();

            expect(snapshotRack()).toEqual(peerRack);
            expect(pastLength()).toBe(2);
        });

        it('refuses the whole grouped redo and writes nothing when a peer changed one of two targets', async () => {
            await seed();
            await executeAppActionBatch(
                [setParam('arp-1', 'pattern_len', 4), setBypass('arp-2', true)],
                ATOMIC_OPTIONS
            );
            await undo();
            await setYeastProcessorParam(null, 'arp-1', { name: 'pattern_len', value: 5 });
            const peerRack = snapshotRack();

            await redo();

            expect(snapshotRack()).toEqual(peerRack);
        });
    });

    describe('a batch the admission rule accepts', () => {
        describe.each(EXACT_BATCH_ROWS)('$name', ({ batch }) => {
            it.each(MODES)('commits the $mode batch and undoes and redoes it exactly', async (mode) => {
                await seed();

                const { observed, expected, changed } = await roundTrip(batch(), mode);

                expect(observed).toEqual(expected);
                expect(changed).toBe(true);
            });
        });
    });

    describe('a batch adding a processor and then editing its parameters', () => {
        const [, PLAIN_MODE] = MODES;
        const ADD_THEN_EDIT_ROWS: Row[] = [
            {
                name: 'an added arpeggiator followed by a parameter edit',
                batch: () => [addProcessor('arp-4'), setParam('arp-4', 'gate', 0.5)],
            },
            {
                name: 'an added arpeggiator followed by a parameter edit with explicit deviceId',
                batch: () => [
                    {
                        type: 'addYeastProcessor',
                        payload: {
                            processorId: 'arp-4',
                            type: 'arpeggiator',
                            name: 'Arpeggiator',
                            deviceId: DEVICE_ID,
                        },
                    },
                    {
                        type: 'setYeastProcessorParam',
                        payload: { processorId: 'arp-4', paramId: 'gate', value: 0.5, deviceId: DEVICE_ID },
                    },
                ],
            },
            {
                name: 'an added arpeggiator followed by chained parameter edits',
                batch: () => [
                    addProcessor('arp-4'),
                    setParam('arp-4', 'gate', 0.5),
                    setGuardedParam('arp-4', 'gate', 0.6, 0.5),
                ],
            },
        ];

        describe.each(ADD_THEN_EDIT_ROWS)('$name', ({ batch }) => {
            it('commits the plain batch and undoes and redoes it exactly', async () => {
                await seed();

                const { observed, expected, changed } = await roundTrip(batch(), PLAIN_MODE);

                expect(observed).toEqual(expected);
                expect(changed).toBe(true);
            });
        });

        it('commits a plain batch setting a parameter to the default value with one undo entry', async () => {
            await seed();
            const defaultGate = PROCESSOR_PARAM_DEFAULTS.arpeggiator.gate;
            if (defaultGate === undefined) {
                throw new Error('Expected arpeggiator default gate');
            }
            const before = snapshotRack();
            const result = await executeAppActionBatch(
                [addProcessor('arp-4'), setParam('arp-4', 'gate', defaultGate)],
                PLAIN_OPTIONS
            );
            const after = snapshotRack();
            expect(result.status).toBe('committed');
            expect(pastLength()).toBe(1);

            await undo();
            expect(snapshotRack()).toEqual(before);

            await redo();
            expect(snapshotRack()).toEqual(after);
        });
    });

    describe('a batch the admission rule refuses', () => {
        describe.each(REFUSED_BATCH_ROWS)('$name', ({ batch }) => {
            it.each(MODES)('refuses the $mode batch with nothing written and no undo entry', async (mode) => {
                await seed();
                const before = snapshotRack();

                const result = await executeAppActionBatch(batch(), mode.options);

                expect({
                    refused: result.status === 'rejected' || result.status === 'conflicted',
                    rack: snapshotRack(),
                    entries: pastLength(),
                }).toEqual({ refused: true, rack: before, entries: 0 });
            });
        });
    });

    describe('a batch editing two Yeast devices whose racks share processor ids', () => {
        const DEVICE_A = 'yeast-device-a';
        const DEVICE_B = 'yeast-device-b';

        function yeastTrack(trackId: string, deviceId: string): ReturnType<typeof createTrack> {
            return {
                ...createTrack({
                    id: trackId,
                    initialAlternativeId: `${trackId}-alt`,
                    name: trackId,
                    kind: 'midi',
                    withoutDefaultDevice: true,
                }),
                devices: [{ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
            };
        }

        /** What the rows below change on one rack: the order, and the gate and first step velocity of `arp-1`. */
        function summary(deviceId: string) {
            const rack = readYeastRack(deviceId);
            const arp = rack.processors.find((entry) => entry.id === 'arp-1');
            return {
                ids: rack.processors.map((entry) => entry.id),
                gate: arp?.params?.gate,
                velocity: arp ? decodeArpPatternParams(arp.params)[0]?.velocity : undefined,
            };
        }

        function rackProcessor(deviceId: string, processorId: string) {
            const found = readYeastRack(deviceId).processors.find((entry) => entry.id === processorId);
            if (!found) {
                throw new Error(`Expected processor ${processorId} on ${deviceId}`);
            }
            return structuredClone(found);
        }

        function paramOn(deviceId: string, paramId: string, value: number): AppAction {
            return { type: 'setYeastProcessorParam', payload: { processorId: 'arp-1', paramId, value, deviceId } };
        }

        function patternOn(deviceId: string, velocity: number): AppAction {
            return {
                type: 'setYeastArpPattern',
                payload: { processorId: 'arp-1', steps: patternWithVelocity(velocity), deviceId },
            };
        }

        /** A pattern edit guarded by the pattern `deviceId`'s rack holds now, as an undo leg records it. */
        function guardedPatternOn(deviceId: string, velocity: number): AppAction {
            return {
                type: 'setYeastArpPattern',
                payload: {
                    processorId: 'arp-1',
                    steps: patternWithVelocity(velocity),
                    expectedSteps: decodeArpPatternParams(rackProcessor(deviceId, 'arp-1').params),
                    deviceId,
                },
            };
        }

        function reorderOn(deviceId: string): AppAction {
            return {
                type: 'reorderYeastProcessor',
                payload: {
                    processorId: 'arp-1',
                    toIndex: 1,
                    expectedOrder: readYeastRack(deviceId).processors.map((entry) => entry.id),
                    deviceId,
                },
            };
        }

        function removeOn(deviceId: string, processorId: string): AppAction {
            return {
                type: 'removeYeastProcessor',
                payload: {
                    processorId,
                    expectedProcessor: rackProcessor(deviceId, processorId),
                    expectedIndex: readYeastRack(deviceId).processors.findIndex((entry) => entry.id === processorId),
                    deviceId,
                },
            };
        }

        function addOn(deviceId: string, processorId: string): AppAction {
            return {
                type: 'addYeastProcessor',
                payload: { processorId, type: 'arpeggiator', name: 'Arpeggiator', deviceId },
            };
        }

        /** An atomic batch refuses an addition or a removal, whose compensation is not guarded, so those rows run plain. */
        const [, PLAIN_MODE] = MODES;

        type CrossRackRow = {
            name: string;
            modes: readonly (typeof MODES)[number][];
            batch: () => AppAction[];
            /** What each rack ends up as, over what it held before the batch. */
            expectedA: Partial<ReturnType<typeof summary>>;
            expectedB: Partial<ReturnType<typeof summary>>;
        };

        const CROSS_RACK_ROWS: CrossRackRow[] = [
            {
                name: 'a parameter of rack A beside the removal of the same processor id from rack B',
                modes: [PLAIN_MODE],
                batch: () => [paramOn(DEVICE_A, 'gate', 0.5), removeOn(DEVICE_B, 'arp-1')],
                expectedA: { gate: 0.5 },
                expectedB: { ids: ['arp-2'], gate: undefined, velocity: undefined },
            },
            {
                name: 'the order of rack A beside the addition of a processor to rack B',
                modes: [PLAIN_MODE],
                batch: () => [reorderOn(DEVICE_A), addOn(DEVICE_B, 'arp-3')],
                expectedA: { ids: ['arp-2', 'arp-1'] },
                expectedB: { ids: ['arp-1', 'arp-2', 'arp-3'] },
            },
            {
                name: 'the order of rack A beside the removal of a processor from rack B',
                modes: [PLAIN_MODE],
                batch: () => [reorderOn(DEVICE_A), removeOn(DEVICE_B, 'arp-2')],
                expectedA: { ids: ['arp-2', 'arp-1'] },
                expectedB: { ids: ['arp-1'] },
            },
            {
                name: 'the arp pattern of rack A beside an arp pattern key of rack B',
                modes: MODES,
                batch: () => [patternOn(DEVICE_A, 40), paramOn(DEVICE_B, 'pattern_0_velocity', 60)],
                expectedA: { velocity: 40 },
                expectedB: { velocity: 60 },
            },
            {
                name: 'the arp pattern of rack A beside a guarded arp pattern of rack B',
                modes: MODES,
                batch: () => [patternOn(DEVICE_A, 40), guardedPatternOn(DEVICE_B, 60)],
                expectedA: { velocity: 40 },
                expectedB: { velocity: 60 },
            },
            {
                name: 'an arp pattern key of rack A beside the arp pattern of rack B',
                modes: MODES,
                batch: () => [paramOn(DEVICE_A, 'pattern_0_velocity', 60), patternOn(DEVICE_B, 40)],
                expectedA: { velocity: 60 },
                expectedB: { velocity: 40 },
            },
        ];

        beforeEach(async () => {
            trackStore.set({
                tracks: [yeastTrack('track-a', DEVICE_A), yeastTrack('track-b', DEVICE_B)],
                selectedTrackId: 'track-a',
                ghostClips: [],
            });
            yeastStore.hydrate();
            registerHandlers();
            for (const deviceId of [DEVICE_B, DEVICE_A]) {
                setActiveYeastDevice(deviceId);
                for (const processorId of ['arp-1', 'arp-2']) {
                    await executeAppAction({
                        type: 'addYeastProcessor',
                        payload: { processorId, type: 'arpeggiator', name: 'Arpeggiator', deviceId },
                    });
                }
                await setYeastArpPattern(null, 'arp-1', patternWithVelocity(SEED_VELOCITY));
            }
            flushAutomergeStorageWrites();
            clearUndoHistory();
        });

        it('round-trips atomic structural edits on independent racks with repeated legacy IDs', async () => {
            const beforeA = structuredClone(readYeastRack(DEVICE_A));
            const beforeB = structuredClone(readYeastRack(DEVICE_B));
            const result = await executeAppActionBatch(
                [removeOn(DEVICE_A, 'arp-2'), addOn(DEVICE_B, 'arp-3')],
                ATOMIC_OPTIONS
            );
            expect(result.status).toBe('committed');
            const afterA = structuredClone(readYeastRack(DEVICE_A));
            const afterB = structuredClone(readYeastRack(DEVICE_B));
            expect(afterA.processors.map((entry) => entry.id)).toEqual(['arp-1']);
            expect(afterB.processors.map((entry) => entry.id)).toEqual(['arp-1', 'arp-2', 'arp-3']);
            await undo();
            expect(readYeastRack(DEVICE_A)).toEqual(beforeA);
            expect(readYeastRack(DEVICE_B)).toEqual(beforeB);
            await redo();
            expect(readYeastRack(DEVICE_A)).toEqual(afterA);
            expect(readYeastRack(DEVICE_B)).toEqual(afterB);
        });

        it('refuses removal of a shared Groove identity without touching either rack or assignment', async () => {
            const previous = grooveTemplateStore.value ? structuredClone(grooveTemplateStore.value) : null;
            try {
                grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
                for (const deviceId of [DEVICE_A, DEVICE_B]) {
                    await executeAppAction({
                        type: 'addYeastProcessor',
                        payload: { deviceId, processorId: 'shared-groove', type: 'groove', name: 'Groove' },
                    });
                }
                flushAutomergeStorageWrites();
                clearUndoHistory();
                const unassignedRacks = [
                    structuredClone(readYeastRack(DEVICE_A)),
                    structuredClone(readYeastRack(DEVICE_B)),
                ];
                expect(
                    (await executeAppActionBatch([removeOn(DEVICE_B, 'shared-groove')], ATOMIC_OPTIONS)).status
                ).toBe('rejected');
                expect([readYeastRack(DEVICE_A), readYeastRack(DEVICE_B)]).toEqual(unassignedRacks);
                const consumerId = getScopedGrooveConsumerId({
                    ownerId: YEAST_GROOVE_OWNER_ID,
                    localId: 'shared-groove',
                });
                expect(
                    assignGrooveTemplate({
                        consumerType: 'yeast-processor',
                        consumerId,
                        templateId: 'swing-light',
                        amount: 0.6,
                    }).ok
                ).toBe(true);
                flushAutomergeStorageWrites();
                clearUndoHistory();
                const beforeA = structuredClone(readYeastRack(DEVICE_A));
                const beforeB = structuredClone(readYeastRack(DEVICE_B));
                const assignments = structuredClone(grooveTemplateStore.value?.assignments);
                const result = await executeAppActionBatch([removeOn(DEVICE_B, 'shared-groove')], ATOMIC_OPTIONS);
                expect(result.status).toBe('rejected');
                expect(readYeastRack(DEVICE_A)).toEqual(beforeA);
                expect(readYeastRack(DEVICE_B)).toEqual(beforeB);
                expect(grooveTemplateStore.value?.assignments).toEqual(assignments);
                expect(pastLength()).toBe(0);
            } finally {
                grooveTemplateStore.set(previous);
            }
        });

        it('refuses two structural edits to one rack before either write', async () => {
            const before = structuredClone(readYeastRack(DEVICE_B));
            const result = await executeAppActionBatch(
                [addOn(DEVICE_B, 'arp-3'), addOn(DEVICE_B, 'arp-4')],
                ATOMIC_OPTIONS
            );
            expect(result.status).toBe('rejected');
            expect(readYeastRack(DEVICE_B)).toEqual(before);
            expect(pastLength()).toBe(0);
        });

        describe.each(CROSS_RACK_ROWS)('$name', ({ modes, batch, expectedA, expectedB }) => {
            it.each(modes)(
                'commits the $mode batch, each rack takes only its own change, undo and redo are exact',
                async (mode) => {
                    const beforeA = summary(DEVICE_A);
                    const beforeB = summary(DEVICE_B);
                    const actions = batch();

                    const result = await executeAppActionBatch(actions, mode.options);
                    flushAutomergeStorageWrites();

                    expect(result).toMatchObject({ status: 'committed' });
                    expect(summary(DEVICE_A)).toEqual({ ...beforeA, ...expectedA });
                    expect(summary(DEVICE_B)).toEqual({ ...beforeB, ...expectedB });
                    const afterA = structuredClone(readYeastRack(DEVICE_A));
                    const afterB = structuredClone(readYeastRack(DEVICE_B));

                    for (let step = 0; step < mode.undoUnits(actions); step += 1) {
                        await undo();
                    }
                    flushAutomergeStorageWrites();
                    expect(summary(DEVICE_A)).toEqual(beforeA);
                    expect(summary(DEVICE_B)).toEqual(beforeB);

                    for (let step = 0; step < mode.undoUnits(actions); step += 1) {
                        await redo();
                    }
                    flushAutomergeStorageWrites();
                    expect(readYeastRack(DEVICE_A)).toEqual(afterA);
                    expect(readYeastRack(DEVICE_B)).toEqual(afterB);
                }
            );
        });
    });
});
