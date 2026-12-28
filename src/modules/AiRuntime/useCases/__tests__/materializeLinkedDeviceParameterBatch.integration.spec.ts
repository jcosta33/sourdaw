import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    parseVersionedCommandEnvelope,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { bridgeDeviceToolCall } from '../../transformers/llmActionStrategies/deviceStrategy';
import { compilePendingActionCommandEnvelopes } from '../compilePendingActionCommandEnvelopes';
import { getProjectContext } from '../getProjectContext';
import { materializeActionStateGuards } from '../materializeActionStateGuards';
import { validateActions } from '../validateActions';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: vi.fn(),
}));

type Write = readonly [paramId: string, value: number];

const PLACED = { amount: 50, threshold: -18, ratio: 4 };
const AMOUNT: Write = ['amount', 70];
const THRESHOLD: Write = ['threshold', -20];
const RATIO: Write = ['ratio', 8];

function registerHandlers(): void {
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
}

function seed(parameterValues: Record<string, number>, type = 'gluten'): void {
    const track = createTrack({ id: 'bus', name: 'Drums', kind: 'audio' });
    track.devices = [{ id: 'device-1', name: 'Device', type, bypassed: false, parameterValues }];
    trackStore.set(sanitizeTrackSnapshot({ tracks: [track], selectedTrackId: track.id }));
    flushAutomergeStorageWrites();
    clearUndoHistory();
}

function propose(paramId: string, value: number) {
    return bridgeDeviceToolCall({
        call: { id: paramId, name: 'setDeviceParameter', arguments: { deviceId: 'device-1', paramId, value } },
        context: getProjectContext(),
        index: 0,
        sectionSignatures: [],
    });
}

function proposals(writes: readonly Write[]) {
    return writes.map(([paramId, value]) => {
        const result = propose(paramId, value);
        if (!result || !('type' in result)) {
            throw new Error(JSON.stringify(result));
        }
        return result;
    });
}

function materialize(actions: Parameters<typeof materializeActionStateGuards>[0]): AppAction[] {
    const result = materializeActionStateGuards(actions, getProjectContext());
    if (result.status !== 'accepted') {
        throw new Error(result.reason);
    }
    return result.actions;
}

function materialized(writes: readonly Write[]): AppAction[] {
    return materialize(validateActions(proposals(writes)));
}

/** A write as a preset or a single command states it, with nothing pinned. */
function unpinned(deviceId: string, [paramId, value]: Write) {
    return { type: 'setDeviceParameter' as const, payload: { deviceId, paramId, value } };
}

function linkedValuesByAction(actions: readonly AppAction[]) {
    return actions.map((action) => (action.type === 'setDeviceParameter' ? action.payload.linkedValues : undefined));
}

async function run(actions: readonly AppAction[]): Promise<void> {
    await executeAppActionBatch(actions, { groupId: 'linked', groupLabel: 'Linked batch' });
    flushAutomergeStorageWrites();
}

async function reopen(): Promise<void> {
    await Promise.resolve();
    clearHandlerRegistry();
    registerHandlers();
}

function values(deviceIndex = 0) {
    return trackStore.value!.tracks[0]!.devices[deviceIndex]!.parameterValues;
}

/** What the engine was last given for each parameter. */
function played(): Record<string, number> {
    const { calls } = vi.mocked(updateDeviceParam).mock;
    return Object.fromEntries(calls.map(([, , paramId, value]) => [paramId, value]));
}

async function writeElsewhere(paramId: string, value: number): Promise<void> {
    await executeAppAction(unpinned('device-1', [paramId, value]));
    flushAutomergeStorageWrites();
}

beforeEach(() => {
    fillActionDispatchRegisteredPorts();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('linked parameter batch');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    clearHandlerRegistry();
    registerHandlers();
    resetActionReplayAuthority();
    setArrangementEventBus({ emit: () => Promise.resolve() });
    vi.mocked(updateDeviceParam).mockClear();
});

afterEach(() => {
    clearUndoHistory();
    resetActionReplayAuthority();
    clearHandlerRegistry();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
});

describe('an agent batch that sets Amount and what Amount sets along', () => {
    it.each<[string, Write[], typeof PLACED]>([
        ['Amount then Threshold', [AMOUNT, THRESHOLD], { amount: 70, threshold: -20, ratio: 6.2 }],
        ['Threshold then Amount', [THRESHOLD, AMOUNT], { amount: 70, threshold: -20, ratio: 6.2 }],
        ['Amount then Ratio', [AMOUNT, RATIO], { amount: 70, threshold: -29.5, ratio: 8 }],
        ['Ratio then Amount', [RATIO, AMOUNT], { amount: 70, threshold: -29.5, ratio: 8 }],
        ['all three', [AMOUNT, THRESHOLD, RATIO], { amount: 70, threshold: -20, ratio: 8 }],
    ])('keeps every value it names, and undoes and redoes them: %s', async (_name, writes, after) => {
        seed(PLACED);
        const expected = { ...after, ratio: expect.closeTo(after.ratio) };

        await run(materialized(writes));

        expect(values()).toEqual(expected);
        expect(played()).toEqual(expected);

        await undo();
        flushAutomergeStorageWrites();

        expect(values()).toEqual(PLACED);
        expect(played()).toEqual(PLACED);

        await redo();
        flushAutomergeStorageWrites();

        expect(values()).toEqual(expected);
        expect(played()).toEqual(expected);
    });

    it('keeps the later Threshold guard on the value the user had', () => {
        seed(PLACED);

        const actions = materialized([AMOUNT, THRESHOLD]);

        expect(linkedValuesByAction(actions)).toEqual([
            {
                threshold: { value: -18, expectedValue: -18 },
                ratio: { value: expect.closeTo(6.2), expectedValue: 4 },
            },
            undefined,
        ]);
        expect(actions[1]).toMatchObject({ payload: { expectedValue: -18 } });
    });

    it('keeps what is saved beside an Amount the batch leaves where it was', async () => {
        const older = { amount: 70, threshold: -12, ratio: 3 };
        seed(older);

        const actions = materialized([AMOUNT, THRESHOLD]);
        await run(actions);

        expect(linkedValuesByAction(actions)[0]).toEqual({
            threshold: { value: -12, expectedValue: -12 },
            ratio: { value: 3, expectedValue: 3 },
        });
        expect(values()).toEqual({ amount: 70, threshold: -20, ratio: 3 });
    });

    it('materializes a proposal the same way the second time', () => {
        seed(PLACED);
        const validated = validateActions(proposals([THRESHOLD, AMOUNT]));

        const first = materialize(validated);

        expect(materialize(validated)).toEqual(first);
    });

    it('carries the values into the versioned command, an absent one included', () => {
        seed({ amount: 50, ratio: 4 });
        const actions = materialized([AMOUNT, RATIO]);

        const [amount] = compilePendingActionCommandEnvelopes({
            actions,
            actionLabels: ['Amount', 'Ratio'],
            group: { groupId: 'linked', groupLabel: 'Linked batch' },
            projectRevision: 'revision-1',
        });

        expect(parseVersionedCommandEnvelope(amount!)).toMatchObject({
            status: 'valid',
            envelope: {
                arguments: {
                    linkedValues: {
                        threshold: { value: -29.5, expectedValue: null },
                        ratio: { value: 4, expectedValue: 4 },
                    },
                },
            },
        });
    });

    it('is refused whole when another writer moved Threshold first', async () => {
        seed(PLACED);
        const actions = materialized([AMOUNT, THRESHOLD]);
        await writeElsewhere('threshold', -10);

        await run(actions);

        expect(values()).toEqual({ amount: 50, threshold: -10, ratio: 4 });
    });

    it('is refused whole in the reverse order when another writer moved Threshold first', async () => {
        seed(PLACED);
        const actions = materialized([THRESHOLD, AMOUNT]);
        await writeElsewhere('threshold', -10);

        await run(actions);

        expect(values()).toEqual({ amount: 50, threshold: -10, ratio: 4 });
    });

    it('leaves a Ratio another writer moved, which it did not name', async () => {
        seed(PLACED);
        const actions = materialized([AMOUNT, THRESHOLD]);
        await writeElsewhere('ratio', 3);

        await run(actions);

        expect(values()).toEqual({ amount: 70, threshold: -20, ratio: 3 });

        await undo();

        expect(values()).toEqual({ amount: 50, threshold: -18, ratio: 3 });
    });

    it('is still undone and redone after the saved session is reopened', async () => {
        seed(PLACED);
        await run(materialized([AMOUNT, THRESHOLD]));
        await reopen();

        await undo();

        expect(values()).toEqual(PLACED);

        await redo();

        expect(values()).toEqual({ amount: 70, threshold: -20, ratio: expect.closeTo(6.2) });
    });

    it('saves what Amount derives for a Threshold the project does not hold', async () => {
        seed({ amount: 50, ratio: 4 });

        expect(propose('threshold', -20)).not.toHaveProperty('type');

        await run(materialized([AMOUNT, RATIO]));

        expect(values()).toEqual({ amount: 70, threshold: -29.5, ratio: 8 });

        await undo();

        expect(values()).toEqual({ amount: 50, ratio: 4 });
    });

    it('keeps them in a batch that pins nothing, and after the session is reopened', async () => {
        seed(PLACED);

        await run(materialize([unpinned('device-1', THRESHOLD), unpinned('device-1', AMOUNT)]));
        await reopen();

        expect(values()).toEqual({ amount: 70, threshold: -20, ratio: expect.closeTo(6.2) });

        await undo();

        expect(values()).toEqual(PLACED);
    });

    it('keeps the values it names on a device the same batch adds', async () => {
        seed({});
        const deviceId = 'device-added';
        const guards = { expectedTrackId: 'bus', expectedDeviceType: 'gluten', expectedTrackFrozen: false };
        const pinned = (write: Write, expectedValue: number) => {
            const { type, payload } = unpinned(deviceId, write);
            return { type, payload: { ...payload, ...guards, expectedValue } };
        };

        await run(
            materialize([
                { type: 'addDevice', payload: { trackId: 'bus', deviceType: 'gluten', deviceId } },
                pinned(THRESHOLD, -18),
                pinned(AMOUNT, 50),
            ])
        );

        expect(values(1)).toMatchObject({ amount: 70, threshold: -20, ratio: expect.closeTo(6.2) });
    });
});

describe('a batch that names nothing Amount sets along', () => {
    const compressor = { 'comp-threshold': -18, 'comp-ratio': 4 };
    const compressorWrites: Write[] = [
        ['comp-threshold', -20],
        ['comp-ratio', 8],
    ];

    it.each<[string, string, Record<string, number>, Write[]]>([
        ['Amount alone', 'gluten', PLACED, [AMOUNT]],
        ['Threshold and Ratio', 'gluten', PLACED, [THRESHOLD, RATIO]],
        ['a device that sets nothing along', 'builtin-compressor', compressor, compressorWrites],
    ])('is materialized as it was proposed: %s', (_name, type, saved, writes) => {
        seed(saved, type);
        const validated = validateActions(proposals(writes));

        const actions = materialize(validated);

        expect(actions).toStrictEqual(
            validated.map((action) => ({
                type: action.type,
                payload: { ...action.payload, automationRecordingPolicy: 'suppressed' },
            }))
        );
    });
});
