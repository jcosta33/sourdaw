import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { type AppAction } from '#/utils/handlerContract';

import { type YeastArpStepSnapshot } from '../../events/yeastAppActions';
import { decodeArpPatternParams } from '../../models/ArpPattern';
import { PROCESSOR_PARAM_DEFAULTS } from '../../models/ProcessorCatalog';
import { readYeastRack, setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';
import { reorderYeastProcessor } from '../../useCases/reorderYeastProcessor';
import { setYeastArpPattern } from '../../useCases/setYeastArpPattern';
import { setYeastProcessorParam } from '../../useCases/setYeastProcessorParam';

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

type YeastGuardType =
    'setYeastProcessorParam' | 'setYeastArpPattern' | 'setYeastProcessorBypass' | 'reorderYeastProcessor';

type GuardCase = {
    type: YeastGuardType;
    /** The action, then a second action of the same type on the same target. */
    action: AppAction;
    /** Absent when no second same-target action differs from the live state (see the bypass case). */
    secondAction?: AppAction;
    /** The guarded value read back from the live rack. */
    read: () => unknown;
    before: () => unknown;
    afterFirst: () => unknown;
    afterSecond?: () => unknown;
    /** A foreign write of the same state, after the action committed. */
    /** Absent when the only foreign value equals the restored one, so the undo is a harmless no-op. */
    foreignWrite?: () => Promise<unknown>;
    foreign?: () => unknown;
    /** A different earlier action that changes the same state and has no projector. */
    /** Absent where the earlier action is itself refused in an atomic batch. */
    unprojectedEarlier?: AppAction;
    /** Expected-state payload keys of the recorded inverse. */
    expectedKeys: string[];
};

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

const PROCESSOR_VELOCITY = decodeArpPatternParams(PROCESSOR_PARAM_DEFAULTS.arpeggiator)[0]?.velocity ?? 100;
const order = () => readYeastRack(DEVICE_ID).processors.map((entry) => entry.id);
const velocity = () => decodeArpPatternParams(processor('arp-1').params)[0]?.velocity;

const cases: GuardCase[] = [
    {
        type: 'setYeastProcessorParam',
        action: { type: 'setYeastProcessorParam', payload: { processorId: 'arp-1', paramId: 'pattern_len', value: 4 } },
        secondAction: {
            type: 'setYeastProcessorParam',
            payload: { processorId: 'arp-1', paramId: 'pattern_len', value: 6 },
        },
        read: () => processor('arp-1').params?.pattern_len,
        before: () => 8,
        afterFirst: () => 4,
        afterSecond: () => 6,
        foreignWrite: () => setYeastProcessorParam('arp-1', 'pattern_len', 5),
        foreign: () => 5,
        unprojectedEarlier: {
            type: 'setYeastArpPattern',
            payload: { processorId: 'arp-1', steps: patternWithVelocity(55).slice(0, 4) },
        },
        expectedKeys: ['expectedValue'],
    },
    {
        type: 'setYeastArpPattern',
        action: { type: 'setYeastArpPattern', payload: { processorId: 'arp-1', steps: patternWithVelocity(40) } },
        secondAction: { type: 'setYeastArpPattern', payload: { processorId: 'arp-1', steps: patternWithVelocity(60) } },
        read: velocity,
        before: () => decodeArpPatternParams(PROCESSOR_PARAM_DEFAULTS.arpeggiator)[0]?.velocity,
        afterFirst: () => 40,
        afterSecond: () => 60,
        foreignWrite: () => setYeastArpPattern('arp-1', patternWithVelocity(90)),
        foreign: () => 90,
        unprojectedEarlier: {
            type: 'setYeastProcessorParam',
            payload: { processorId: 'arp-1', paramId: 'pattern_len', value: 4 },
        },
        expectedKeys: ['expectedSteps'],
    },
    {
        type: 'setYeastProcessorBypass',
        action: {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'arp-1', bypassed: true, expectedBypassed: false },
        },
        secondAction: {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'arp-1', bypassed: false, expectedBypassed: true },
        },
        read: () => processor('arp-1').bypassed,
        before: () => false,
        afterFirst: () => true,
        afterSecond: () => false,
        // No foreignWrite: the only other bypass value equals the one the undo restores, so a foreign write
        // leaves the undo a harmless no-op rather than a conflict.
        expectedKeys: ['expectedBypassed'],
    },
    {
        type: 'reorderYeastProcessor',
        action: {
            type: 'reorderYeastProcessor',
            payload: { processorId: 'arp-1', toIndex: 2, expectedOrder: PROCESSOR_IDS },
        },
        secondAction: {
            type: 'reorderYeastProcessor',
            payload: { processorId: 'arp-1', toIndex: 1, expectedOrder: ['arp-2', 'arp-3', 'arp-1'] },
        },
        read: order,
        before: () => PROCESSOR_IDS,
        afterFirst: () => ['arp-2', 'arp-3', 'arp-1'],
        afterSecond: () => ['arp-2', 'arp-1', 'arp-3'],
        foreignWrite: async () => reorderYeastProcessor(1, 0),
        foreign: () => ['arp-3', 'arp-2', 'arp-1'],
        expectedKeys: ['expectedOrder'],
    },
];

const compensationRefusal = (type: string) => `Action compensation is not guarded inside an atomic batch: ${type}`;
const notCompensable = (type: string) => `Action is not compensable inside an atomic batch: ${type}`;

function snapshotRack() {
    return structuredClone(readYeastRack(DEVICE_ID));
}

function registerHandlers(strip?: { type: YeastGuardType; keys: string[] }): void {
    clearHandlerRegistry();
    const maps = getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true });
    if (!strip) {
        registerProductionCommandHandlers(maps);
        return;
    }
    const wrapped = maps.map((map) => {
        const original = (map as Record<string, unknown>)[strip.type] as
            { describe: (action: AppAction, context?: unknown) => { inverseAction?: AppAction | null } } | undefined;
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
                        Object.entries(inverse.payload).filter(([key]) => !strip.keys.includes(key))
                    );
                    return { ...description, inverseAction: { ...inverse, payload } };
                },
            },
        };
    });
    registerProductionCommandHandlers(wrapped);
}

describe('Yeast edit compensation guards', () => {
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

    async function seed(strip?: { type: YeastGuardType; keys: string[] }): Promise<void> {
        registerHandlers();
        for (const processorId of PROCESSOR_IDS) {
            await executeAppAction({
                type: 'addYeastProcessor',
                payload: { processorId, type: 'arpeggiator', name: 'Arpeggiator' },
            });
        }
        // Writing a pattern stores its length, so seed it once and the exact-rack comparisons start from it.
        await setYeastArpPattern('arp-1', patternWithVelocity(PROCESSOR_VELOCITY));
        flushAutomergeStorageWrites();
        clearUndoHistory();
        if (strip) {
            registerHandlers(strip);
        }
    }

    beforeEach(() => {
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
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearUndoHistory();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    describe.each(cases)('$type', (guard) => {
        it('commits in an atomic compensated batch and undo restores the exact prior rack', async () => {
            await seed();
            const prior = snapshotRack();
            expect(guard.read()).toEqual(guard.before());

            const result = await executeAppActionBatch([guard.action], { source: 'prompt', requireCompensation: true });

            expect(result.status).toBe('committed');
            expect(guard.read()).toEqual(guard.afterFirst());

            await undo();
            expect(snapshotRack()).toEqual(prior);
        });

        it.runIf(guard.foreignWrite !== undefined)(
            'refuses the undo and keeps a foreign edit of the same state',
            async () => {
                await seed();
                await executeAppActionBatch([guard.action], { source: 'prompt', requireCompensation: true });
                await guard.foreignWrite?.();
                expect(guard.read()).toEqual(guard.foreign?.());
                const pastBefore = undoHistoryStore.value?.past.length;

                await undo();

                expect(guard.read()).toEqual(guard.foreign?.());
                expect(undoHistoryStore.value?.past).toHaveLength(pastBefore ?? 0);
                expect(undoHistoryStore.value?.future).toHaveLength(0);
            }
        );

        it('redoes the new value after an undo', async () => {
            await seed();
            await executeAppActionBatch([guard.action], { source: 'prompt', requireCompensation: true });
            await undo();

            await redo();

            expect(guard.read()).toEqual(guard.afterFirst());
        });

        it('stays refused when the recorded inverse carries no expected state', async () => {
            await seed({ type: guard.type, keys: guard.expectedKeys });
            const prior = snapshotRack();

            const result = await executeAppActionBatch([guard.action], { source: 'prompt', requireCompensation: true });

            expect(result).toMatchObject({ status: 'rejected', reason: compensationRefusal(guard.type) });
            expect(snapshotRack()).toEqual(prior);
        });

        it.runIf(guard.secondAction !== undefined)(
            'undoes two same-type actions on one target back to the exact pre-batch rack',
            async () => {
                await seed();
                const prior = snapshotRack();
                const actions = [guard.action];
                if (guard.secondAction) {
                    actions.push(guard.secondAction);
                }

                const result = await executeAppActionBatch(actions, {
                    source: 'prompt',
                    requireCompensation: true,
                    groupId: 'guard-batch',
                    groupLabel: 'Guard batch',
                });

                expect(result.status).toBe('committed');
                expect(guard.read()).toEqual(guard.afterSecond?.());

                await undo();
                expect(snapshotRack()).toEqual(prior);
            }
        );

        it.runIf(guard.unprojectedEarlier !== undefined)(
            'rejects the batch when an earlier different action changes the same state unprojected',
            async () => {
                await seed();
                const prior = snapshotRack();
                const actions = [guard.action];
                if (guard.unprojectedEarlier) {
                    actions.unshift(guard.unprojectedEarlier);
                }

                const result = await executeAppActionBatch(actions, {
                    source: 'prompt',
                    requireCompensation: true,
                });

                expect(result).toMatchObject({ status: 'rejected', reason: notCompensable(guard.type) });
                expect(snapshotRack()).toEqual(prior);
            }
        );
    });
});
