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
import { clearUndoHistory, executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { createAutomationLane, type AutomationPoint } from '../../../models/Automation';
import { type Modulator } from '../../../models/Modulator';
import { automationStore } from '../../../stores/automationStore';
import { modulationStore } from '../../../stores/modulationStore';
import { setAutomationParameterRangeResolver } from '../../../useCases/automation/automationParameterRangeDependencies';
import { getAutomationHandlers, type AutomationHandlersMap } from '../../../useCases/getAutomationHandlers';

const TRACK_ID = 'track-1';
const BUS_ID = 'bus-1';
const LANE_ID = 'lane-1';
const SECTION_ID = 'section-1';
const MOD_ID = 'mod-lfo-1';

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

const BASE_MODULATOR: Modulator = {
    id: MOD_ID,
    name: 'Filter LFO',
    trackId: TRACK_ID,
    kind: 'lfo',
    config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: true, phase: 0, depth: 0.5 },
    mappings: [{ targetTrackId: TRACK_ID, targetDeviceId: 'dev-1', targetParamId: 'cutoff', amount: 0.35 }],
    enabled: true,
};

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

function mutateModulator(updater: (modulator: Modulator) => Modulator): void {
    const state = modulationStore.value;
    if (!state) {
        throw new Error('Expected seeded modulation store');
    }
    modulationStore.set({
        modulators: state.modulators.map((modulator) => (modulator.id === MOD_ID ? updater(modulator) : modulator)),
    });
}

describe('Automation conflict guards and undo step-over (#8414 Slice 2b)', () => {
    let document: Record<string, unknown>;

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
        setNotificationEventBus(
            createEventBus<{ 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload }>()
        );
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
        modulationStore.set({ modulators: [structuredClone(BASE_MODULATOR)] });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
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

    it('guards addAutomationPoint against missing lane and duplicate pointId and records expectedPoint on undo', async () => {
        const handler = getHandler('addAutomationPoint');
        const missingLane: Extract<AppAction, { type: 'addAutomationPoint' }> = {
            type: 'addAutomationPoint',
            payload: { laneId: 'missing-lane', pointId: 'pt-x', beat: 2, value: 0.5 },
        };
        expect(await handler.execute(missingLane)).toEqual({
            status: 'conflict',
            reason: 'Automation lane is unavailable: missing-lane',
        });

        const duplicateId: Extract<AppAction, { type: 'addAutomationPoint' }> = {
            type: 'addAutomationPoint',
            payload: { laneId: LANE_ID, pointId: 'pt-0', beat: 4, value: 0.9 },
        };
        expect(await handler.execute(duplicateId)).toEqual({ status: 'conflict' });

        const action: Extract<AppAction, { type: 'addAutomationPoint' }> = {
            type: 'addAutomationPoint',
            payload: { laneId: LANE_ID, pointId: 'pt-new', beat: 5, value: 0.6 },
        };
        const description = handler.describe(action);
        expect(description.inverseAction).toMatchObject({
            type: 'removeAutomationPoint',
            payload: {
                laneId: LANE_ID,
                pointId: 'pt-new',
                expectedPoint: {
                    id: 'pt-new',
                    beat: 5,
                    value: 0.6,
                    curve: 'linear',
                    tension: 0,
                },
            },
        });
    });

    it('guards addAutomationLane against missing target while keeping duplicate lane as no-write', async () => {
        const handler = getHandler('addAutomationLane');
        const missingTrack: Extract<AppAction, { type: 'addAutomationLane' }> = {
            type: 'addAutomationLane',
            payload: { trackId: 'missing-track', parameterId: 'gain', parameterName: 'Gain', laneId: 'lane-new' },
        };
        expect(await handler.execute(missingTrack)).toEqual({
            status: 'conflict',
            reason: 'Track is unavailable: missing-track',
        });

        const duplicateLane: Extract<AppAction, { type: 'addAutomationLane' }> = {
            type: 'addAutomationLane',
            payload: { trackId: TRACK_ID, parameterId: 'gain', parameterName: 'Gain', laneId: 'lane-dup' },
        };
        expect(await handler.execute(duplicateLane)).toEqual({ status: 'no-write' });
    });

    it('guards setAutomationLaneEnabled on undo/redo divergence and supports undo/redo when clean', async () => {
        const action: Extract<AppAction, { type: 'setAutomationLaneEnabled' }> = {
            type: 'setAutomationLaneEnabled',
            payload: { laneId: LANE_ID, enabled: false },
        };
        await executeAppAction(action);
        expect(automationStore.value?.lanes[0]?.enabled).toBe(false);

        await undo();
        expect(automationStore.value?.lanes[0]?.enabled).toBe(true);

        const redoEntry = undoHistoryStore.value?.future[0];
        expect(redoEntry).toMatchObject({
            kind: 'action',
            redoAction: {
                type: 'setAutomationLaneEnabled',
                payload: { laneId: LANE_ID, enabled: false, expectedEnabled: true },
            },
        });

        await redo();
        expect(automationStore.value?.lanes[0]?.enabled).toBe(false);

        const handler = getHandler('setAutomationLaneEnabled');
        const diverged: Extract<AppAction, { type: 'setAutomationLaneEnabled' }> = {
            type: 'setAutomationLaneEnabled',
            payload: { laneId: LANE_ID, enabled: true, expectedEnabled: true },
        };
        expect(handler.isNoop?.(diverged)).toBe(false);
        expect(await handler.execute(diverged)).toEqual({ status: 'conflict' });
        expect(automationStore.value?.lanes[0]?.enabled).toBe(false);
    });

    it('guards removeAutomationPoint redo via stamped expectedPoint when a collaborator edits the point', async () => {
        const action: Extract<AppAction, { type: 'removeAutomationPoint' }> = {
            type: 'removeAutomationPoint',
            payload: { laneId: LANE_ID, pointIndex: 1, pointId: 'pt-1' },
        };
        await executeAppAction(action);
        expect(automationStore.value?.lanes[0]?.points.some((point) => point.id === 'pt-1')).toBe(false);

        await undo();
        expect(automationStore.value?.lanes[0]?.points.find((point) => point.id === 'pt-1')?.value).toBe(0.5);

        const modifiedPoints = BASE_POINTS.map((point) => (point.id === 'pt-1' ? { ...point, value: 0.99 } : point));
        mutateLanePoints(modifiedPoints);

        const handler = getHandler('removeAutomationPoint');
        expect(action.payload).toHaveProperty('expectedPoint', BASE_POINTS[1]);
        expect(await handler.execute(action)).toEqual({ status: 'conflict' });
        expect(automationStore.value?.lanes[0]?.points.find((point) => point.id === 'pt-1')?.value).toBe(0.99);
    });

    const transformCases: readonly Extract<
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
    >[] = [
        { type: 'scaleAutomation', payload: { laneId: LANE_ID, factor: 0.5, anchor: 0 } },
        { type: 'stretchAutomation', payload: { laneId: LANE_ID, factor: 2, anchorBeat: 0 } },
        { type: 'invertAutomation', payload: { laneId: LANE_ID } },
        { type: 'reverseAutomation', payload: { laneId: LANE_ID } },
        { type: 'thinAutomation', payload: { laneId: LANE_ID, tolerance: 0.25 } },
        { type: 'quantizeAutomation', payload: { laneId: LANE_ID, gridSize: 1 } },
    ];

    it.each(transformCases)('$type stamps expectedPoints and conflicts on diverged redo', async (rawAction) => {
        const action = structuredClone(rawAction);
        const handler = getHandler(action.type);
        const description = handler.describe(action as never);
        expect(description.redoAction).toBeUndefined();
        expect(action.payload).toHaveProperty('expectedPoints', BASE_POINTS);

        const peerPoints: AutomationPoint[] = [
            ...BASE_POINTS,
            { id: 'peer-pt', beat: 6, value: 0.3, curve: 'linear', tension: 0 },
        ];
        mutateLanePoints(peerPoints);

        expect(handler.isNoop?.(action as never)).toBe(false);
        expect(await handler.execute(action as never)).toEqual({ status: 'conflict' });
        expect(automationStore.value?.lanes[0]?.points).toEqual(peerPoints);
    });

    it('guards modulation handlers against divergence while preserving orthogonal update undo', async () => {
        const addModHandler = getHandler('addModulator');
        const duplicateAdd: Extract<AppAction, { type: 'addModulator' }> = {
            type: 'addModulator',
            payload: {
                modulatorId: MOD_ID,
                modulator: {
                    name: 'Duplicate',
                    trackId: TRACK_ID,
                    kind: 'lfo',
                    config: BASE_MODULATOR.config,
                    mappings: [],
                    enabled: true,
                },
            },
        };
        expect(await addModHandler.execute(duplicateAdd)).toEqual({ status: 'conflict' });

        // Rename via executeAppAction, then concurrently toggle `enabled`; undo must still restore the name.
        await executeAppAction({
            type: 'updateModulator',
            payload: { modulatorId: MOD_ID, patch: { name: 'Warm LFO' } },
        });
        expect(modulationStore.value?.modulators[0]?.name).toBe('Warm LFO');

        mutateModulator((modulator) => ({ ...modulator, enabled: false }));
        await undo();
        expect(modulationStore.value?.modulators[0]?.name).toBe('Filter LFO');
        expect(modulationStore.value?.modulators[0]?.enabled).toBe(false);

        const divergedRemove: Extract<AppAction, { type: 'removeModulator' }> = {
            type: 'removeModulator',
            payload: {
                modulatorId: MOD_ID,
                expectedModulator: BASE_MODULATOR,
            },
        };
        expect(await getHandler('removeModulator').execute(divergedRemove)).toEqual({ status: 'conflict' });

        const divergedAddMapping: Extract<AppAction, { type: 'addMapping' }> = {
            type: 'addMapping',
            payload: {
                modulatorId: MOD_ID,
                mapping: BASE_MODULATOR.mappings[0]!,
                expectedAbsent: true,
            },
        };
        expect(await getHandler('addMapping').execute(divergedAddMapping)).toEqual({ status: 'conflict' });

        const divergedRemoveMapping: Extract<AppAction, { type: 'removeMapping' }> = {
            type: 'removeMapping',
            payload: {
                modulatorId: MOD_ID,
                target: { targetTrackId: TRACK_ID, targetDeviceId: 'dev-1', targetParamId: 'cutoff' },
                expectedMapping: { ...BASE_MODULATOR.mappings[0]!, amount: 0.99 },
            },
        };
        expect(await getHandler('removeMapping').execute(divergedRemoveMapping)).toEqual({ status: 'conflict' });
    });

    it('steps over a diverged transform entry during undo when guarded handlers flag canReportConflict', async () => {
        await executeAppAction({
            type: 'setAutomationLaneEnabled',
            payload: { laneId: LANE_ID, enabled: false },
        });
        await executeAppAction({
            type: 'scaleAutomation',
            payload: { laneId: LANE_ID, factor: 0.5, anchor: 0 },
        });
        expect(undoStore.value?.past).toHaveLength(2);

        mutateLanePoints([
            ...automationStore.value!.lanes[0]!.points,
            { id: 'peer-extra', beat: 8, value: 0.7, curve: 'linear', tension: 0 },
        ]);

        // First undo conflicts on the diverged transform, leaving history parked for step-over / refusing to clobber peer data.
        await undo();
        expect(automationStore.value?.lanes[0]?.points.some((point) => point.id === 'peer-extra')).toBe(true);
        expect(automationStore.value?.lanes[0]?.enabled).toBe(true);
    });
});
