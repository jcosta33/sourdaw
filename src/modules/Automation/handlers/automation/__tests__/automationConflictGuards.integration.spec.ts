import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, markerStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getAutomationParameterRange,
    getAutomationParameterUnavailableReason,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    isAppActionConflictError,
    redo,
    undo,
} from '#/modules/Command/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { createAutomationLane, type AutomationPoint } from '../../../models/Automation';
import { automationStore } from '../../../stores/automationStore';
import { modulationStore } from '../../../stores/modulationStore';
import { setAutomationParameterRangeResolver } from '../../../useCases/automation/automationParameterRangeDependencies';
import { getAutomationHandlers, type AutomationHandlersMap } from '../../../useCases/getAutomationHandlers';

const TRACK_ID = 'track-1';
const BUS_ID = 'bus-1';
const LANE_ID = 'lane-1';
const SECTION_ID = 'section-1';

const ALL_AUTOMATION_ACTION_TYPES = [
    'addAutomationLane',
    'removeAutomationLane',
    'setAutomationLaneEnabled',
    'insertAutomationLanePoints',
    'addAutomationPoint',
    'automateSendRange',
    'automateSendRanges',
    'automateTrackGainRange',
    'automateParameterRange',
    'removeSendAutomationRange',
    'removeSendAutomationRanges',
    'removeTrackGainAutomationRange',
    'removeAutomationPoint',
    'scaleAutomation',
    'stretchAutomation',
    'invertAutomation',
    'reverseAutomation',
    'thinAutomation',
    'quantizeAutomation',
    'restoreAutomationLanePoints',
    'restoreAutomationPointPresence',
    'addModulator',
    'removeModulator',
    'updateModulator',
    'addMapping',
    'removeMapping',
] as const satisfies readonly AppAction['type'][];

const BASE_POINTS: AutomationPoint[] = [
    { id: 'pt-0', beat: 0, value: 0.2, curve: 'linear', tension: 0 },
    { id: 'pt-1', beat: 1, value: 0.5, curve: 'linear', tension: 0 },
    { id: 'pt-2', beat: 2, value: 0.8, curve: 'linear', tension: 0 },
    { id: 'pt-3', beat: 3.5, value: 0.4, curve: 'linear', tension: 0 },
];

type TransformAction = Extract<
    AppAction,
    {
        type:
            | 'scaleAutomation'
            | 'stretchAutomation'
            | 'invertAutomation'
            | 'reverseAutomation'
            | 'thinAutomation'
            | 'quantizeAutomation';
    }
>;

const TRANSFORM_CASES: readonly TransformAction[] = [
    { type: 'scaleAutomation', payload: { laneId: LANE_ID, factor: 0.5, anchor: 0 } },
    { type: 'stretchAutomation', payload: { laneId: LANE_ID, factor: 2, anchorBeat: 0 } },
    { type: 'invertAutomation', payload: { laneId: LANE_ID } },
    { type: 'reverseAutomation', payload: { laneId: LANE_ID } },
    { type: 'thinAutomation', payload: { laneId: LANE_ID, tolerance: 0.25 } },
    { type: 'quantizeAutomation', payload: { laneId: LANE_ID, gridSize: 1 } },
];

function seedLane(points: AutomationPoint[] = BASE_POINTS, enabled = true): void {
    automationStore.set({
        lanes: [
            {
                ...createAutomationLane(TRACK_ID, 'gain', 'Gain'),
                id: LANE_ID,
                enabled,
                points: structuredClone(points),
            },
        ],
    });
}

function seedTracksAndSection(): void {
    const audioTrack = {
        ...createTrack({ id: TRACK_ID, name: 'Lead', kind: 'audio', withoutDefaultDevice: true }),
        gain: 0.5,
        automationMode: 'read' as const,
        frozen: false,
        sends: [{ busId: BUS_ID, level: 0.5, preFader: false }],
    };
    const busTrack = {
        ...createTrack({ id: BUS_ID, name: 'Reverb', kind: 'bus', withoutDefaultDevice: true }),
        gain: 0.5,
        automationMode: 'read' as const,
        frozen: false,
        sends: [],
    };
    setTrackStoreState({ ...defaultTrackState, tracks: [audioTrack, busTrack] });
    markerStore.set({
        markers: [],
        sections: [{ id: SECTION_ID, name: 'Chorus', startBeat: 8, endBeat: 16, color: '#ff0000' }],
    });
    transportStore.set({ ...defaultTransportState, timeSignatureNumerator: 4, timeSignatureDenominator: 4 });
}

function getHandler<ActionType extends keyof AutomationHandlersMap>(type: ActionType) {
    return getAutomationHandlers()[type];
}

function mutateLanePoints(points: AutomationPoint[]): void {
    const state = automationStore.value;
    if (!state) {
        throw new Error('Expected seeded automation store');
    }
    automationStore.set({
        lanes: state.lanes.map((lane) => (lane.id === LANE_ID ? { ...lane, points: structuredClone(points) } : lane)),
    });
}

function describeTransform(
    action: TransformAction,
    context?: Parameters<AutomationHandlersMap['scaleAutomation']['describe']>[1]
) {
    switch (action.type) {
        case 'scaleAutomation':
            return getHandler('scaleAutomation').describe(action, context);
        case 'stretchAutomation':
            return getHandler('stretchAutomation').describe(action, context);
        case 'invertAutomation':
            return getHandler('invertAutomation').describe(action, context);
        case 'reverseAutomation':
            return getHandler('reverseAutomation').describe(action, context);
        case 'thinAutomation':
            return getHandler('thinAutomation').describe(action, context);
        case 'quantizeAutomation':
            return getHandler('quantizeAutomation').describe(action, context);
    }
    throw new Error('Unexpected automation transform');
}

function isTransformNoop(action: TransformAction): boolean | undefined {
    switch (action.type) {
        case 'scaleAutomation':
            return getHandler('scaleAutomation').isNoop?.(action);
        case 'stretchAutomation':
            return getHandler('stretchAutomation').isNoop?.(action);
        case 'invertAutomation':
            return getHandler('invertAutomation').isNoop?.(action);
        case 'reverseAutomation':
            return getHandler('reverseAutomation').isNoop?.(action);
        case 'thinAutomation':
            return getHandler('thinAutomation').isNoop?.(action);
        case 'quantizeAutomation':
            return getHandler('quantizeAutomation').isNoop?.(action);
    }
    throw new Error('Unexpected automation transform');
}

function executeTransform(action: TransformAction) {
    switch (action.type) {
        case 'scaleAutomation':
            return getHandler('scaleAutomation').execute(action);
        case 'stretchAutomation':
            return getHandler('stretchAutomation').execute(action);
        case 'invertAutomation':
            return getHandler('invertAutomation').execute(action);
        case 'reverseAutomation':
            return getHandler('reverseAutomation').execute(action);
        case 'thinAutomation':
            return getHandler('thinAutomation').execute(action);
        case 'quantizeAutomation':
            return getHandler('quantizeAutomation').execute(action);
    }
    throw new Error('Unexpected automation transform');
}

const notificationBus = createEventBus<{
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
}>();

describe('Automation conflict guards and undo step-over (#8414 Slice 2b)', () => {
    let document: Record<string, unknown>;
    let notifications: NotifyPayload[];
    let unsubscribeNotify: (() => void) | undefined;

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
        notifications = [];
        unsubscribeNotify = notificationBus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(notificationBus);
        document = {};
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(document);
            },
        });
        clearHandlerRegistry();
        registerHandlerMap(getAutomationHandlers());
        clearUndoHistory();
        seedTracksAndSection();
        seedLane();
        modulationStore.set({ modulators: [] });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        unsubscribeNotify?.();
        unsubscribeNotify = undefined;
        setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
        clearUndoHistory();
        clearHandlerRegistry();
        setTrackStoreState({ ...defaultTrackState, tracks: [] });
        automationStore.set({ lanes: [] });
        modulationStore.set({ modulators: [] });
        markerStore.set({ markers: [], sections: [] });
        transportStore.set(defaultTransportState);
        configureAutomergeStoragePort(null);
    });

    it('flags all 26 registered Automation handlers with canReportConflict: true', () => {
        const handlers = getAutomationHandlers();
        const unflagged = ALL_AUTOMATION_ACTION_TYPES.filter((type) => handlers[type].canReportConflict !== true);
        expect(unflagged).toEqual([]);
    });

    it('guards addAutomationPoint, resolves batch valueDb, skips batch deltaDb expectedPoint, and validates exactness', async () => {
        const handler = getHandler('addAutomationPoint');
        expect(
            await handler.execute({
                type: 'addAutomationPoint',
                payload: { laneId: 'missing-lane', pointId: 'pt-x', beat: 2, value: 0.5 },
            })
        ).toEqual({ status: 'conflict', reason: 'Automation lane is unavailable: missing-lane' });

        expect(
            await handler.execute({
                type: 'addAutomationPoint',
                payload: { laneId: LANE_ID, pointId: 'pt-0', beat: 4, value: 0.9 },
            })
        ).toEqual({ status: 'conflict' });

        const invalidOptional = handler.describe({
            type: 'addAutomationPoint',
            payload: { laneId: LANE_ID, pointId: 'pt-bad', beat: 5, value: 0.6, stairSteps: -1 },
        });
        expect(invalidOptional.inverseAction).toEqual({
            type: 'removeAutomationPoint',
            payload: { laneId: LANE_ID, pointIndex: 4, pointId: 'pt-bad' },
        });

        const batchDelta = handler.describe(
            { type: 'addAutomationPoint', payload: { laneId: LANE_ID, pointId: 'pt-delta', beat: 1, deltaDb: -3 } },
            {
                actions: [
                    {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'pt-pre', beat: 1, value: 0.8 },
                    },
                    {
                        type: 'addAutomationPoint',
                        payload: { laneId: LANE_ID, pointId: 'pt-delta', beat: 1, deltaDb: -3 },
                    },
                ],
                actionIndex: 1,
            }
        );
        expect(batchDelta.inverseAction).toEqual({
            type: 'removeAutomationPoint',
            payload: { laneId: LANE_ID, pointIndex: 1, pointId: 'pt-delta' },
        });

        const newLaneAction: AppAction = {
            type: 'addAutomationLane',
            payload: { trackId: TRACK_ID, parameterId: 'gain', parameterName: 'Gain', laneId: 'lane-batch-db' },
        };
        const valueDbAction: Extract<AppAction, { type: 'addAutomationPoint' }> = {
            type: 'addAutomationPoint',
            payload: { laneId: 'lane-batch-db', pointId: 'pt-db', beat: 2, valueDb: 0 },
        };
        const valueDbDesc = handler.describe(valueDbAction, {
            actions: [newLaneAction, valueDbAction],
            actionIndex: 1,
        });
        expect(valueDbDesc.inverseAction).toMatchObject({
            type: 'removeAutomationPoint',
            payload: { laneId: 'lane-batch-db', pointId: 'pt-db', expectedPoint: { id: 'pt-db', beat: 2, value: 1 } },
        });
    });

    it('guards addAutomationLane and preserves existing disabled state during duplicate batch prefix', async () => {
        const addHandler = getHandler('addAutomationLane');
        expect(
            await addHandler.execute({
                type: 'addAutomationLane',
                payload: { trackId: 'missing-track', parameterId: 'gain', parameterName: 'Gain', laneId: 'lane-new' },
            })
        ).toEqual({ status: 'conflict', reason: 'Track is unavailable: missing-track' });

        seedLane(BASE_POINTS, false);
        const dupLane: AppAction = {
            type: 'addAutomationLane',
            payload: { trackId: TRACK_ID, parameterId: 'gain', parameterName: 'Gain', laneId: LANE_ID },
        };
        expect(await addHandler.execute(dupLane)).toEqual({ status: 'no-write' });

        const toggleAction: Extract<AppAction, { type: 'setAutomationLaneEnabled' }> = {
            type: 'setAutomationLaneEnabled',
            payload: { laneId: LANE_ID, enabled: true },
        };
        const toggleDesc = getHandler('setAutomationLaneEnabled').describe(toggleAction, {
            actions: [dupLane, toggleAction],
            actionIndex: 1,
        });
        expect(toggleDesc.inverseAction).toEqual({
            type: 'setAutomationLaneEnabled',
            payload: { laneId: LANE_ID, enabled: false, expectedEnabled: true },
        });
    });

    it('guards setAutomationLaneEnabled across real undo/redo and refuses diverged redo', async () => {
        await executeAppAction({ type: 'setAutomationLaneEnabled', payload: { laneId: LANE_ID, enabled: false } });
        await undo();
        expect(automationStore.value?.lanes[0]?.enabled).toBe(true);
        expect(undoHistoryStore.value?.future[0]).toMatchObject({
            kind: 'action',
            redoAction: {
                type: 'setAutomationLaneEnabled',
                payload: { laneId: LANE_ID, enabled: false, expectedEnabled: true },
            },
        });

        await redo();
        expect(automationStore.value?.lanes[0]?.enabled).toBe(false);
        await undo();
        expect(automationStore.value?.lanes[0]?.enabled).toBe(true);

        // Diverge live lane to false; redo expects true and must conflict without overwriting or consuming the entry.
        const state = automationStore.value!;
        automationStore.set({ lanes: state.lanes.map((lane) => ({ ...lane, enabled: false })) });
        await redo();
        expect(automationStore.value?.lanes[0]?.enabled).toBe(false);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
    });

    it('supports clean undo/redo for ID-less removeAutomationPoint and refuses diverged redo', async () => {
        const idless: AutomationPoint[] = [
            { beat: 0, value: 0.25, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.75, curve: 'linear', tension: 0 },
        ];
        seedLane(idless);
        flushAutomergeStorageWrites();

        await executeAppAction({ type: 'removeAutomationPoint', payload: { laneId: LANE_ID, pointIndex: 0 } });
        expect(automationStore.value?.lanes[0]?.points).toHaveLength(1);

        await undo();
        expect(automationStore.value?.lanes[0]?.points).toHaveLength(2);
        expect(automationStore.value?.lanes[0]?.points[0]?.id).toBeTruthy();

        await redo();
        expect(automationStore.value?.lanes[0]?.points).toHaveLength(1);
        expect(automationStore.value?.lanes[0]?.points[0]?.beat).toBe(4);

        await undo();
        const restored = automationStore.value!.lanes[0]!.points;
        mutateLanePoints([{ ...restored[0]!, value: 0.99 }, restored[1]!]);
        await redo();
        expect(automationStore.value?.lanes[0]?.points[0]?.value).toBe(0.99);
        expect(automationStore.value?.lanes[0]?.points).toHaveLength(2);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
    });

    it('refuses legacy removeAutomationPoint redo without self-stamping live diverged state', () => {
        const legacy: Extract<AppAction, { type: 'removeAutomationPoint' }> = {
            type: 'removeAutomationPoint',
            payload: { laneId: LANE_ID, pointIndex: 1, pointId: 'pt-1' },
        };
        getHandler('removeAutomationPoint').describe(legacy, {
            actions: [legacy],
            actionIndex: 0,
            replaysRecordedHistory: true,
        });
        expect(legacy.payload.expectedPoint).toBeUndefined();
    });

    it('returns no-write for identified removeAutomationPoint when the point or lane is gone while refusing malformed expectedPoint and missing index-only removals', async () => {
        const removeHandler = getHandler('removeAutomationPoint');
        const expectedPoint: AutomationPoint = { id: 'pt-1', beat: 1, value: 0.5, curve: 'linear', tension: 0 };

        expect(
            removeHandler.isNoop?.({
                type: 'removeAutomationPoint',
                payload: {
                    laneId: LANE_ID,
                    pointIndex: 1,
                    pointId: 'missing-point',
                    expectedPoint: { ...expectedPoint, id: 'missing-point' },
                },
            })
        ).toBe(true);

        expect(
            removeHandler.isNoop?.({
                type: 'removeAutomationPoint',
                payload: { laneId: LANE_ID, pointIndex: 99 },
            })
        ).toBe(false);

        expect(
            removeHandler.isNoop?.({
                type: 'removeAutomationPoint',
                payload: {
                    laneId: 'missing-lane',
                    pointIndex: 0,
                    pointId: 'pt-1',
                    expectedPoint: { ...expectedPoint, id: 'other-id' },
                },
            })
        ).toBe(false);

        expect(
            await removeHandler.execute({
                type: 'removeAutomationPoint',
                payload: {
                    laneId: LANE_ID,
                    pointIndex: 1,
                    pointId: 'missing-point',
                    expectedPoint: { ...expectedPoint, id: 'missing-point' },
                },
            })
        ).toEqual({ status: 'no-write' });

        expect(
            await removeHandler.execute({
                type: 'removeAutomationPoint',
                payload: { laneId: 'missing-lane', pointIndex: 0, pointId: 'pt-1', expectedPoint },
            })
        ).toEqual({ status: 'no-write' });

        expect(
            await removeHandler.execute({
                type: 'removeAutomationPoint',
                payload: { laneId: LANE_ID, pointIndex: 99 },
            })
        ).toEqual({ status: 'conflict' });

        expect(
            await removeHandler.execute({
                type: 'removeAutomationPoint',
                payload: {
                    laneId: 'missing-lane',
                    pointIndex: 0,
                    pointId: 'pt-1',
                    expectedPoint: { ...expectedPoint, id: 'other-id' },
                },
            })
        ).toEqual({ status: 'conflict' });

        await executeAppAction({
            type: 'addAutomationPoint',
            payload: { laneId: LANE_ID, pointId: 'pt-added', beat: 5, value: 0.6 },
        });
        mutateLanePoints(BASE_POINTS);
        flushAutomergeStorageWrites();

        const result = await undo();
        expect(result.headConsumed).toBe(true);
        expect(notifications).toEqual([]);
        expect(automationStore.value?.lanes[0]?.points).toEqual(BASE_POINTS);
        expect(undoStore.value?.past).toEqual([]);
    });

    it('refuses empty pointId as a conflict instead of settling as no-op/no-write or falling back to pointIndex', async () => {
        const removeHandler = getHandler('removeAutomationPoint');
        const missingIndexAction: Extract<AppAction, { type: 'removeAutomationPoint' }> = {
            type: 'removeAutomationPoint',
            payload: { laneId: LANE_ID, pointIndex: 99, pointId: '' },
        };
        const existingIndexAction: Extract<AppAction, { type: 'removeAutomationPoint' }> = {
            type: 'removeAutomationPoint',
            payload: { laneId: LANE_ID, pointIndex: 0, pointId: '' },
        };

        expect(removeHandler.isNoop?.(missingIndexAction)).toBe(false);
        expect(removeHandler.validate?.(missingIndexAction, { actions: [missingIndexAction], actionIndex: 0 })).toBe(
            false
        );
        expect(removeHandler.canReapplyAfterDivergence?.(missingIndexAction)).toBe(false);
        expect(await removeHandler.execute(missingIndexAction)).toEqual({ status: 'conflict' });

        expect(removeHandler.isNoop?.(existingIndexAction)).toBe(false);
        expect(removeHandler.validate?.(existingIndexAction, { actions: [existingIndexAction], actionIndex: 0 })).toBe(
            false
        );
        expect(removeHandler.canReapplyAfterDivergence?.(existingIndexAction)).toBe(false);
        expect(await removeHandler.execute(existingIndexAction)).toEqual({ status: 'conflict' });
        expect(automationStore.value?.lanes[0]?.points).toEqual(BASE_POINTS);
    });

    it.each(TRANSFORM_CASES)(
        '$type stamps expectedPoints, skips stamping on replay, and conflicts on divergence',
        async (rawAction) => {
            const action = structuredClone(rawAction);
            const description = describeTransform(action);
            expect(description.redoAction).toBeUndefined();
            expect(action.payload).toHaveProperty('expectedPoints', BASE_POINTS);

            const replayAction = structuredClone(rawAction);
            describeTransform(replayAction, { actions: [replayAction], actionIndex: 0, replaysRecordedHistory: true });
            expect(replayAction.payload.expectedPoints).toBeUndefined();

            const peerPoints: AutomationPoint[] = [
                ...BASE_POINTS,
                { id: 'peer-pt', beat: 6, value: 0.3, curve: 'linear', tension: 0 },
            ];
            mutateLanePoints(peerPoints);

            expect(isTransformNoop(action)).toBe(false);
            expect(await executeTransform(action)).toEqual({ status: 'conflict' });
            expect(automationStore.value?.lanes[0]?.points).toEqual(peerPoints);
        }
    );

    it('projects batch prefixes cleanly for [addAutomationPoint, scaleAutomation]', async () => {
        await executeAppActionBatch(
            [
                { type: 'addAutomationPoint', payload: { laneId: LANE_ID, pointId: 'pt-added', beat: 4, value: 1 } },
                { type: 'scaleAutomation', payload: { laneId: LANE_ID, factor: 0.5, anchor: 0 } },
            ],
            { groupId: 'batch-add-scale', groupLabel: 'Add and scale' }
        );
        expect(automationStore.value?.lanes[0]?.points.find((point) => point.id === 'pt-added')?.value).toBe(0.5);

        await undo();
        expect(automationStore.value?.lanes[0]?.points).toEqual(BASE_POINTS);

        await redo();
        expect(automationStore.value?.lanes[0]?.points.find((point) => point.id === 'pt-added')?.value).toBe(0.5);
    });

    it('projects batch prefixes cleanly for [scaleAutomation, removeAutomationPoint]', async () => {
        await executeAppActionBatch(
            [
                { type: 'scaleAutomation', payload: { laneId: LANE_ID, factor: 0.5, anchor: 0 } },
                { type: 'removeAutomationPoint', payload: { laneId: LANE_ID, pointIndex: 1, pointId: 'pt-1' } },
            ],
            { groupId: 'batch-scale-remove', groupLabel: 'Scale and remove' }
        );
        expect(automationStore.value?.lanes[0]?.points.some((point) => point.id === 'pt-1')).toBe(false);
        expect(automationStore.value?.lanes[0]?.points.find((point) => point.id === 'pt-2')?.value).toBe(0.4);

        await undo();
        expect(automationStore.value?.lanes[0]?.points).toEqual(BASE_POINTS);

        await redo();
        expect(automationStore.value?.lanes[0]?.points.some((point) => point.id === 'pt-1')).toBe(false);
        expect(automationStore.value?.lanes[0]?.points.find((point) => point.id === 'pt-2')?.value).toBe(0.4);
    });

    it('steps over a diverged transform head during undo while keeping it retained and notifying', async () => {
        await executeAppAction({ type: 'setAutomationLaneEnabled', payload: { laneId: LANE_ID, enabled: false } });
        await executeAppAction({ type: 'scaleAutomation', payload: { laneId: LANE_ID, factor: 0.5, anchor: 0 } });
        expect(undoStore.value?.past).toHaveLength(2);

        mutateLanePoints([
            ...automationStore.value!.lanes[0]!.points,
            { id: 'peer-extra', beat: 8, value: 0.7, curve: 'linear', tension: 0 },
        ]);

        // Undo retains the conflicted transform head (`headConsumed: false`), emits the conflict/skip warning,
        // and steps over it to undo the conflict-capable `setAutomationLaneEnabled` entry beneath.
        const result = await undo();
        expect(result.headConsumed).toBe(false);
        expect(automationStore.value?.lanes[0]?.points.some((point) => point.id === 'peer-extra')).toBe(true);
        expect(automationStore.value?.lanes[0]?.enabled).toBe(true);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.past[0]).toMatchObject({ kind: 'action', action: { type: 'scaleAutomation' } });
        expect(undoStore.value?.future).toHaveLength(1);
        expect(undoHistoryStore.value?.future[0]).toMatchObject({
            kind: 'action',
            action: { type: 'setAutomationLaneEnabled' },
        });
        expect(notifications.some((note) => note.level === 'warning' && note.message.includes('Skipped'))).toBe(true);
    });

    it('rejects with a conflict error when executing a diverged guarded action directly', async () => {
        let caught: unknown;
        try {
            await executeAppAction({
                type: 'setAutomationLaneEnabled',
                payload: { laneId: LANE_ID, enabled: false, expectedEnabled: false },
            });
        } catch (error) {
            caught = error;
        }
        expect(isAppActionConflictError(caught)).toBe(true);
    });
});
