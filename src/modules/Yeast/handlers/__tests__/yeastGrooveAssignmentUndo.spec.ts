import { change, from, toJS, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    executeAppActionBatch,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import {
    defaultGrooveTemplateState,
    grooveTemplateProjectRevisionStore,
    grooveTemplateStore,
} from '#/modules/MIDI/stores';
import { assignGrooveTemplate, createGrooveTemplate, getScopedGrooveConsumerId } from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { initGrooveTemplateDirtyTracking } from '#/modules/Project/useCases';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { createDefaultPattern, defaultStep } from '../../models/ArpPattern';
import {
    readAllYeastRackEntries,
    setActiveYeastDevice,
    type YeastProcessorInfo,
    yeastStore,
} from '../../stores/yeastStore';
import { applyYeastControlProjection } from '../../useCases/applyYeastControlProjection';
import { YEAST_GROOVE_OWNER_ID } from '../../useCases/getYeastGrooveAssignment';
import { hydrateYeastState } from '../../useCases/hydrateYeastState';
import { reconcileYeastGrooveAssignments } from '../../useCases/reconcileYeastGrooveAssignments';
import { setYeastProcessorParam } from '../../useCases/setYeastProcessorParam';

const runtime = vi.hoisted(() => ({ apply: vi.fn<() => Promise<void>>() }));
vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: runtime.apply,
    getYeastRuntimeStatus: () => 'ready',
    getYeastRuntimeError: () => undefined,
}));

// Undoing an accidental processor removal (#4124): the removal also deleted the
// processor's groove assignments in the groove store, and the guarded inverse
// used to restore only the processor. The remove action's describe captures the
// assignments pre-write; this spec proves the inverse re-binds them — and that
// redo removes both again — through the full dispatch/undo/redo engine.

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const DEVICE_ID = 'device-groove-undo';

/** A project holding the pinned device: a rack of a device outside the project would read as a deleted device's. */
function holdPinnedDeviceInProject(): void {
    const track = createTrack({
        id: 'midi-track',
        initialAlternativeId: 'alt-1',
        name: 'Track 1',
        kind: 'midi',
        withoutDefaultDevice: true,
    });
    trackStore.set({
        tracks: [
            {
                ...track,
                devices: [{ id: DEVICE_ID, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
            },
        ],
        selectedTrackId: track.id,
        ghostClips: [],
    });
}

/** Add one more track holding a Yeast device, so its rack stays reachable as a live project rack. */
function holdExtraYeastDeviceInProject(trackId: string, deviceId: string): void {
    const state = trackStore.value;
    if (!state) {
        throw new Error('Expected a hydrated track store');
    }
    const track = createTrack({
        id: trackId,
        initialAlternativeId: `${trackId}-alt`,
        name: trackId,
        kind: 'midi',
        withoutDefaultDevice: true,
    });
    trackStore.set({
        ...state,
        tracks: [
            ...state.tracks,
            {
                ...track,
                devices: [{ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
            },
        ],
    });
}
const TEMPLATE_ID = 'swing-undo';

type RootDocument = Record<string, unknown> & { grooveTemplates?: unknown; yeast?: unknown };
type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

function grooveProcessor(): YeastProcessorInfo {
    return { id: 'groove-1', type: 'groove', name: 'Groove', bypassed: false, params: {} };
}

function scopedConsumerId(processorId: string): string {
    return getScopedGrooveConsumerId({ ownerId: YEAST_GROOVE_OWNER_ID, localId: processorId });
}

function liveAssignment(processorId: string) {
    return grooveTemplateStore.value?.assignments.find(
        (assignment) => assignment.consumerId === scopedConsumerId(processorId)
    );
}

function configureInMemoryPort(getDocument: () => Doc<RootDocument>, setDocument: (doc: Doc<RootDocument>) => void) {
    configureAutomergeStoragePort({
        getDoc: getDocument,
        getSemanticMessage: () => undefined,
        hasDoc: () => true,
        mutateDoc: ({ changeFn }) => {
            setDocument(change(getDocument(), (draft) => changeFn(draft)));
        },
    });
}

describe('Yeast processor removal undo restores groove assignments (#4124)', () => {
    let document: Doc<RootDocument>;
    let ambiguousPublication: boolean;
    let notifications: NotifyPayload[];
    let unsubscribeFromNotifications: () => void;
    let unsubscribeDirty: () => void;

    function cleanBaseline(): number {
        flushAutomergeStorageWrites();
        projectStore.set({ ...projectStore.value!, dirty: false });
        return grooveTemplateProjectRevisionStore.value ?? 0;
    }

    function expectDirtyRevision(revision: number): void {
        expect(projectStore.value?.dirty).toBe(true);
        expect(grooveTemplateProjectRevisionStore.value).toBe(revision + 1);
    }

    function seedAssignment(consumerId: string): void {
        expect(
            assignGrooveTemplate({
                consumerType: 'yeast-processor',
                consumerId,
                templateId: 'swing-light',
                amount: 0.6,
            }).ok
        ).toBe(true);
    }

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        runtime.apply.mockReset().mockResolvedValue(undefined);
        ambiguousPublication = false;
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        undoHistoryStore.set({ past: [], future: [] });
        document = from({});
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        configureInMemoryPort(
            () => document,
            (doc) => {
                document = doc;
                if (ambiguousPublication) {
                    throw new Error('Yeast publication observer failed');
                }
            }
        );
        holdPinnedDeviceInProject();
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({
            processors: [
                grooveProcessor(),
                { id: 'filter-1', type: 'filter', name: 'Filter', bypassed: false, params: {} },
            ],
            uiLevel: 3,
        });
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        unsubscribeDirty = initGrooveTemplateDirtyTracking();
    });

    afterEach(() => {
        ambiguousPublication = false;
        unsubscribeFromNotifications();
        unsubscribeDirty();
        // Before the flush, so the clearing write cannot land in the next test's document.
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
    });

    it('re-binds the groove assignments on undo and removes them again on redo', async () => {
        const created = createGrooveTemplate({
            id: TEMPLATE_ID,
            name: 'Swing Undo',
            subdivision: '1/16',
            slots: [{ index: 1, timingOffset: 0.2, dynamicsOffset: 0 }],
            provenance: { type: 'user', sourceId: 'manual' },
        });
        const assigned = assignGrooveTemplate({
            consumerType: 'yeast-processor',
            consumerId: scopedConsumerId('groove-1'),
            templateId: created.template.id,
            amount: 0.75,
        });
        if (!assigned.ok) {
            throw new Error(`Expected the groove assignment to land: ${assigned.error.code}`);
        }

        const revision = cleanBaseline();
        await executeAppAction({
            type: 'removeYeastProcessor',
            payload: {
                processorId: 'groove-1',
                expectedProcessor: grooveProcessor(),
                expectedIndex: 0,
            },
        });
        expect(yeastStore.value?.processors.some((processor) => processor.id === 'groove-1')).toBe(false);
        expect(liveAssignment('groove-1')).toBeUndefined();
        expectDirtyRevision(revision);
        const undoRevision = cleanBaseline();

        const undone = await undo();
        expect(undone.headConsumed).toBe(true);
        expect(yeastStore.value?.processors[0]?.id).toBe('groove-1');
        expect(liveAssignment('groove-1')).toEqual({
            consumerType: 'yeast-processor',
            consumerId: scopedConsumerId('groove-1'),
            templateId: TEMPLATE_ID,
            amount: 0.75,
        });

        expectDirtyRevision(undoRevision);
        const redoRevision = cleanBaseline();
        await redo();
        expectDirtyRevision(redoRevision);
        expect(notifications).toEqual([]);
        expect(yeastStore.value?.processors.some((processor) => processor.id === 'groove-1')).toBe(false);
        expect(liveAssignment('groove-1')).toBeUndefined();
    });

    it('round-trips an atomic exact-device removal with its Groove assignment', async () => {
        seedAssignment(scopedConsumerId('groove-1'));
        flushAutomergeStorageWrites();
        const assignment = structuredClone(liveAssignment('groove-1'));
        const result = await executeAppActionBatch(
            [
                {
                    type: 'removeYeastProcessor',
                    payload: {
                        deviceId: DEVICE_ID,
                        processorId: 'groove-1',
                        expectedProcessor: grooveProcessor(),
                        expectedIndex: 0,
                    },
                },
            ],
            { source: 'prompt', requireCompensation: true, groupId: 'groove-atomic', groupLabel: 'Groove atomic' }
        );
        expect(result.status).toBe('committed');
        expect(liveAssignment('groove-1')).toBeUndefined();
        await undo();
        const restored = yeastStore.value?.processors[0];
        expect({ ...restored, params: restored?.params ?? {} }).toEqual(grooveProcessor());
        expect(liveAssignment('groove-1')).toEqual(assignment);
        await redo();
        expect(liveAssignment('groove-1')).toBeUndefined();
    });

    it('removes and restores a newly added processor through undo and redo', async () => {
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: 'added-1', type: 'groove', name: 'Added groove' },
        });
        flushAutomergeStorageWrites();
        expect(yeastStore.value?.processors.find((processor) => processor.id === 'added-1')).toEqual({
            id: 'added-1',
            type: 'groove',
            name: 'Added groove',
            bypassed: false,
        });
        expect(grooveTemplateStore.value?.assignments).toEqual([]);
        expect(toJS(document)).toMatchObject({
            yeast: {
                racks: {
                    [DEVICE_ID]: {
                        processors: {
                            'added-1': {
                                deleted: false,
                                value: {
                                    id: 'added-1',
                                    type: 'groove',
                                    name: 'Added groove',
                                    bypassed: false,
                                    params: {},
                                },
                            },
                        },
                    },
                },
            },
            grooveTemplates: { assignments: {} },
        });

        const undone = await undo();
        flushAutomergeStorageWrites();
        expect(undone.headConsumed).toBe(true);
        expect(yeastStore.value?.processors.some((processor) => processor.id === 'added-1')).toBe(false);
        expect(grooveTemplateStore.value?.assignments).toEqual([]);
        expect(toJS(document)).toMatchObject({
            yeast: { racks: { [DEVICE_ID]: { processors: { 'added-1': { deleted: true } } } } },
            grooveTemplates: { assignments: {} },
        });

        await redo();
        flushAutomergeStorageWrites();
        expect(yeastStore.value?.processors.find((processor) => processor.id === 'added-1')).toEqual({
            id: 'added-1',
            type: 'groove',
            name: 'Added groove',
            bypassed: false,
        });
        expect(grooveTemplateStore.value?.assignments).toEqual([]);
        expect(toJS(document)).toMatchObject({
            yeast: {
                racks: {
                    [DEVICE_ID]: {
                        processors: {
                            'added-1': {
                                deleted: false,
                                value: { id: 'added-1', params: {} },
                            },
                        },
                    },
                },
            },
            grooveTemplates: { assignments: {} },
        });
        expect(notifications).toEqual([]);
    });

    it('keeps a changed processor and the redo entry when a nonempty parameter conflicts', async () => {
        await executeAppAction({
            type: 'removeYeastProcessor',
            payload: { processorId: 'groove-1', expectedProcessor: grooveProcessor(), expectedIndex: 0 },
        });
        await undo();
        const restored = yeastStore.value!;
        yeastStore.set({
            ...restored,
            processors: restored.processors.map((processor) =>
                processor.id === 'groove-1' ? { ...processor, params: { amount: 0.5 } } : processor
            ),
        });
        flushAutomergeStorageWrites();
        expect(toJS(document)).toMatchObject({
            yeast: {
                racks: {
                    [DEVICE_ID]: {
                        processors: { 'groove-1': { deleted: false, value: { params: { amount: 0.5 } } } },
                    },
                },
            },
        });

        await redo();

        expect(yeastStore.value?.processors.find((processor) => processor.id === 'groove-1')?.params).toEqual({
            amount: 0.5,
        });
        const history = undoHistoryStore.value;
        if (!history) {
            throw new Error('Expected undo history');
        }
        expect(history.future).toHaveLength(1);
        expect(notifications).toEqual([
            { level: 'warning', message: 'Cannot redo "Remove Yeast processor": project state has changed' },
        ]);
    });

    it('restores a rack with no groove assignments for the removed processor unchanged', async () => {
        await executeAppAction({
            type: 'removeYeastProcessor',
            payload: {
                processorId: 'filter-1',
                expectedProcessor: { id: 'filter-1', type: 'filter', name: 'Filter', bypassed: false, params: {} },
                expectedIndex: 1,
            },
        });
        expect(yeastStore.value?.processors).toHaveLength(1);

        const undone = await undo();
        expect(undone.headConsumed).toBe(true);
        expect(yeastStore.value?.processors.map((processor) => processor.id)).toEqual(['groove-1', 'filter-1']);
        expect(grooveTemplateStore.value?.assignments).toEqual([]);
    });
    const cleanupActions = [
        { type: 'addYeastProcessor', payload: { processorId: 'new-filter', type: 'filter', name: 'New filter' } },
        {
            type: 'removeYeastProcessor',
            payload: {
                processorId: 'filter-1',
                expectedProcessor: { id: 'filter-1', type: 'filter', name: 'Filter', bypassed: false, params: {} },
                expectedIndex: 1,
                deviceId: DEVICE_ID,
            },
        },
        {
            type: 'reorderYeastProcessor',
            payload: {
                processorId: 'filter-1',
                toIndex: 0,
                expectedOrder: ['groove-1', 'filter-1', 'arp-1'],
                deviceId: DEVICE_ID,
            },
        },
        {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'filter-1', bypassed: true, expectedBypassed: false, deviceId: DEVICE_ID },
        },
        {
            type: 'setYeastProcessorParam',
            payload: { processorId: 'arp-1', paramId: 'mode', value: 1, expectedValue: 0, deviceId: DEVICE_ID },
        },
        {
            type: 'setYeastArpPattern',
            payload: {
                processorId: 'arp-1',
                steps: [{ ...defaultStep(), octaveOffset: 1 }],
                expectedSteps: createDefaultPattern(8),
                deviceId: DEVICE_ID,
            },
        },
    ] satisfies AppAction[];

    it("lands an edit naming no device on the active rack while another device's rack is stored, leaving that rack untouched", async () => {
        seedRacks();
        flushAutomergeStorageWrites();
        const otherProcessors = (): YeastProcessorInfo[] | undefined =>
            readAllYeastRackEntries().find((entry) => entry.deviceId === 'other-device')?.state.processors;
        const otherProcessorsBefore = structuredClone(otherProcessors());
        expect(otherProcessorsBefore).toHaveLength(1);

        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'arp-1', paramId: 'mode', value: 1, expectedValue: 0 },
        });
        flushAutomergeStorageWrites();

        expect(yeastStore.value?.processors.find((entry) => entry.id === 'arp-1')?.params?.mode).toBe(1);
        expect(otherProcessors()).toEqual(otherProcessorsBefore);
    });

    it("lists the viewed device's first write while a transaction holds it, so the reconcile keeps the groove assignment, and drops it on rollback", () => {
        const unstoredDeviceId = 'device-never-stored';
        holdExtraYeastDeviceInProject('never-stored-track', unstoredDeviceId);
        setActiveYeastDevice(unstoredDeviceId);
        flushAutomergeStorageWrites();
        const listedDeviceIds = (): string[] => readAllYeastRackEntries().map((entry) => entry.deviceId);
        expect(listedDeviceIds()).not.toContain(unstoredDeviceId);
        seedAssignment(scopedConsumerId('groove-new'));

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            yeastStore.set({
                processors: [{ ...grooveProcessor(), id: 'groove-new' }],
                uiLevel: 3,
            });
            return { listed: listedDeviceIds(), changed: reconcileYeastGrooveAssignments() };
        });
        if (transaction.status !== 'returned') {
            throw transaction.error;
        }

        expect(transaction.value.listed).toContain(unstoredDeviceId);
        expect(transaction.value.changed).toBe(false);
        expect(liveAssignment('groove-new')).toBeDefined();

        transaction.abort();
        expect(listedDeviceIds()).not.toContain(unstoredDeviceId);
    });

    function seedRacks(): void {
        holdExtraYeastDeviceInProject('other-track', 'other-device');
        setActiveYeastDevice('other-device');
        yeastStore.set({ processors: [{ ...grooveProcessor(), id: 'other-groove' }], uiLevel: 3 });
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({
            processors: [
                grooveProcessor(),
                { id: 'filter-1', type: 'filter', name: 'Filter', bypassed: false, params: {} },
                { id: 'arp-1', type: 'arpeggiator', name: 'Arp', bypassed: false, params: { mode: 0 } },
            ],
            uiLevel: 3,
        });
        seedAssignment(scopedConsumerId('groove-1'));
        seedAssignment(scopedConsumerId('other-groove'));
    }

    it.each(cleanupActions)(
        '$type publishes one notification for multi-row cleanup while preserving every live rack',
        async (action) => {
            seedRacks();
            seedAssignment('orphan');
            seedAssignment(scopedConsumerId('orphan'));
            const revision = cleanBaseline();
            await executeAppAction(action);
            expect(grooveTemplateStore.value?.assignments.map((assignment) => assignment.consumerId).sort()).toEqual(
                [scopedConsumerId('groove-1'), scopedConsumerId('other-groove')].sort()
            );
            expect(toJS(document)).toMatchObject({
                grooveTemplates: {
                    assignments: {
                        '["yeast-processor","orphan"]': { deleted: true },
                        [JSON.stringify(['yeast-processor', scopedConsumerId('orphan')])]: { deleted: true },
                        [JSON.stringify(['yeast-processor', scopedConsumerId('other-groove')])]: { deleted: false },
                    },
                },
                yeast: { racks: { 'other-device': { processors: { 'other-groove': { deleted: false } } } } },
            });
            expectDirtyRevision(revision);
        }
    );

    it.each(cleanupActions)('$type dirties genuinely published ambiguous cleanup truth', async (action) => {
        seedRacks();
        seedAssignment('orphan');
        const revision = cleanBaseline();
        ambiguousPublication = true;
        await expect(executeAppAction(action)).rejects.toMatchObject({
            name: 'AppActionCommittedError',
            cause: { message: 'Yeast publication observer failed' },
        });
        expect(toJS(document)).toMatchObject({
            grooveTemplates: { assignments: { '["yeast-processor","orphan"]': { deleted: true } } },
        });
        expect(grooveTemplateStore.value?.assignments.some((assignment) => assignment.consumerId === 'orphan')).toBe(
            false
        );
        expectDirtyRevision(revision);
    });

    it.each(cleanupActions)('$type without groove cleanup publishes no groove notification', async (action) => {
        seedRacks();
        const assignments = structuredClone(grooveTemplateStore.value?.assignments);
        const revision = cleanBaseline();
        await executeAppAction(action);
        expect(grooveTemplateStore.value?.assignments).toEqual(assignments);
        expect(projectStore.value?.dirty).toBe(false);
        expect(grooveTemplateProjectRevisionStore.value).toBe(revision);
    });

    it('restores both captured assignments after cleaning a separate orphan on the add Undo leg', async () => {
        seedAssignment('groove-1');
        seedAssignment(scopedConsumerId('groove-1'));
        const originalAssignments = structuredClone(grooveTemplateStore.value?.assignments);
        const revision = cleanBaseline();
        await executeAppAction({
            type: 'removeYeastProcessor',
            payload: { processorId: 'groove-1', expectedProcessor: grooveProcessor(), expectedIndex: 0 },
        });
        expect(grooveTemplateStore.value?.assignments).toEqual([]);
        expectDirtyRevision(revision);
        seedAssignment('separate-orphan');
        const undoRevision = cleanBaseline();
        await undo();
        expect(grooveTemplateStore.value?.assignments).toEqual(originalAssignments);
        expect(yeastStore.value?.processors.map((processor) => processor.id)).toEqual(['groove-1', 'filter-1']);
        expect(toJS(document)).toMatchObject({
            grooveTemplates: {
                assignments: {
                    '["yeast-processor","groove-1"]': { deleted: false },
                    '["yeast-processor","separate-orphan"]': { deleted: true },
                },
            },
        });
        expectDirtyRevision(undoRevision);
        const redoRevision = cleanBaseline();
        await redo();
        expect(grooveTemplateStore.value?.assignments).toEqual([]);
        expectDirtyRevision(redoRevision);
    });

    it.each(cleanupActions.slice(4))(
        '$type waits for runtime acknowledgement before publication, then dirties',
        async (action) => {
            seedRacks();
            seedAssignment('orphan');
            const revision = cleanBaseline();
            const originalDocument = document;
            const acknowledgement = Promise.withResolvers<void>();
            runtime.apply.mockReturnValueOnce(acknowledgement.promise);
            const execution = executeAppAction(action);
            await vi.waitFor(() => expect(runtime.apply).toHaveBeenCalled());
            expect(document).toBe(originalDocument);
            expect(
                grooveTemplateStore.value?.assignments.some((assignment) => assignment.consumerId === 'orphan')
            ).toBe(false);
            expect(projectStore.value?.dirty).toBe(false);
            expect(grooveTemplateProjectRevisionStore.value).toBe(revision);
            acknowledgement.resolve();
            await execution;
            expect(document).not.toBe(originalDocument);
            expectDirtyRevision(revision);
        }
    );

    it.each(cleanupActions.slice(4))(
        '$type rolls back cleanup without notification when the awaited runtime fails',
        async (action) => {
            seedRacks();
            seedAssignment('orphan');
            const revision = cleanBaseline();
            const originalDocument = document;
            const originalGrooves = structuredClone(grooveTemplateStore.value);
            const originalRack = structuredClone(yeastStore.value?.processors);
            const originalHistory = structuredClone(undoHistoryStore.value);
            const acknowledgement = Promise.withResolvers<void>();
            runtime.apply.mockReturnValueOnce(acknowledgement.promise);
            const execution = executeAppAction(action);
            const rejected = expect(execution).rejects.toThrow('worker acknowledgement failed');
            await vi.waitFor(() => expect(runtime.apply).toHaveBeenCalled());
            expect(document).toBe(originalDocument);
            acknowledgement.reject(new Error('worker acknowledgement failed'));
            await rejected;
            expect(document).toBe(originalDocument);
            expect(grooveTemplateStore.value).toEqual(originalGrooves);
            expect(yeastStore.value?.processors).toEqual(originalRack);
            expect(undoHistoryStore.value).toEqual(originalHistory);
            expect(projectStore.value?.dirty).toBe(false);
            expect(grooveTemplateProjectRevisionStore.value).toBe(revision);
        }
    );

    it.each(cleanupActions.slice(4))(
        '$type discards pending cleanup when real batch authority is revoked during worker acknowledgement',
        async (action) => {
            seedRacks();
            seedAssignment('orphan');
            const revision = cleanBaseline();
            const originalDocument = document;
            const originalGrooves = structuredClone(grooveTemplateStore.value);
            const originalRack = structuredClone(yeastStore.value?.processors);
            const originalHistory = structuredClone(undoHistoryStore.value);
            const acknowledgement = Promise.withResolvers<void>();
            runtime.apply.mockReturnValueOnce(acknowledgement.promise);
            const controller = new AbortController();
            const execution = executeAppActionBatch([action], {
                signal: controller.signal,
                shouldExecute: () => !controller.signal.aborted,
            });
            await vi.waitFor(() => expect(runtime.apply).toHaveBeenCalled());
            expect(document).toBe(originalDocument);
            controller.abort();
            acknowledgement.resolve();
            expect(await execution).toMatchObject({ status: 'cancelled' });
            expect(document).toBe(originalDocument);
            expect(grooveTemplateStore.value).toEqual(originalGrooves);
            expect(yeastStore.value?.processors).toEqual(originalRack);
            expect(undoHistoryStore.value).toEqual(originalHistory);
            expect(projectStore.value?.dirty).toBe(false);
            expect(grooveTemplateProjectRevisionStore.value).toBe(revision);
        }
    );

    it('refuses a late status callback after its captured storage transaction was aborted', async () => {
        const revision = cleanBaseline();
        const originalDocument = document;
        const originalRack = structuredClone(yeastStore.value);
        const acknowledgement = Promise.withResolvers<void>();
        runtime.apply.mockReturnValueOnce(acknowledgement.promise);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => applyYeastControlProjection([]));
        if (transaction.status !== 'returned') {
            throw new Error('Expected a suspended projection transaction');
        }
        transaction.abort();
        acknowledgement.resolve();
        await expect(transaction.value).rejects.toThrow('Automerge storage transaction has already settled (aborted)');
        expect(document).toBe(originalDocument);
        expect(yeastStore.value).toEqual(originalRack);
        expect(projectStore.value?.dirty).toBe(false);
        expect(grooveTemplateProjectRevisionStore.value).toBe(revision);
    });

    it('keeps transient audition and real file hydration clean even when hydration cleans an orphan', async () => {
        seedAssignment('orphan');
        const revision = cleanBaseline();
        const originalDocument = document;
        await setYeastProcessorParam(null, 'groove-1', { name: 'amount', value: 0.8 }, true);
        expect(document).toBe(originalDocument);
        expect(grooveTemplateProjectRevisionStore.value).toBe(revision);
        hydrateYeastState({ racks: { [DEVICE_ID]: { processors: [grooveProcessor()] } } });
        flushAutomergeStorageWrites();
        expect(grooveTemplateStore.value?.assignments).toEqual([]);
        expect(toJS(document)).toMatchObject({
            grooveTemplates: { assignments: { '["yeast-processor","orphan"]': { deleted: true } } },
        });
        expect(projectStore.value?.dirty).toBe(false);
        expect(grooveTemplateProjectRevisionStore.value).toBe(revision);
    });

    describe('an edit naming a non-active rack', () => {
        const OTHER_DEVICE_ID = 'device-groove-other';

        function otherRackProcessors(): YeastProcessorInfo[] {
            return [
                { ...grooveProcessor(), id: 'other-groove' },
                { id: 'other-filter', type: 'filter', name: 'Filter', bypassed: false, params: {} },
            ];
        }

        beforeEach(() => {
            const tracks = [DEVICE_ID, OTHER_DEVICE_ID].map((deviceId) => ({
                ...createTrack({
                    id: `track-${deviceId}`,
                    initialAlternativeId: `alt-${deviceId}`,
                    name: deviceId,
                    kind: 'midi',
                    withoutDefaultDevice: true,
                }),
                devices: [{ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
            }));
            trackStore.set({ tracks, selectedTrackId: tracks[0]?.id ?? null, ghostClips: [] });
            setActiveYeastDevice(OTHER_DEVICE_ID);
            yeastStore.set({ processors: otherRackProcessors(), uiLevel: 3 });
            setActiveYeastDevice(DEVICE_ID);
            seedAssignment(scopedConsumerId('groove-1'));
            seedAssignment(scopedConsumerId('other-groove'));
        });

        const NON_ACTIVE_EDITS = [
            {
                type: 'removeYeastProcessor',
                payload: {
                    processorId: 'other-filter',
                    expectedProcessor: {
                        id: 'other-filter',
                        type: 'filter',
                        name: 'Filter',
                        bypassed: false,
                        params: {},
                    },
                    expectedIndex: 1,
                    deviceId: OTHER_DEVICE_ID,
                },
            },
            {
                type: 'setYeastProcessorBypass',
                payload: {
                    processorId: 'other-filter',
                    bypassed: true,
                    expectedBypassed: false,
                    deviceId: OTHER_DEVICE_ID,
                },
            },
        ] satisfies AppAction[];

        it.each(NON_ACTIVE_EDITS)(
            '$type drops an orphaned assignment, keeps every rack groove assignment and dirties the project',
            async (action) => {
                seedAssignment('orphan');
                const revision = cleanBaseline();

                await executeAppAction(action);

                expect(
                    grooveTemplateStore.value?.assignments.map((assignment) => assignment.consumerId).sort()
                ).toEqual([scopedConsumerId('groove-1'), scopedConsumerId('other-groove')].sort());
                expect(yeastStore.value?.processors.map((processor) => processor.id)).toEqual(['groove-1', 'filter-1']);
                expectDirtyRevision(revision);
            }
        );

        it("drops a removed groove processor's assignment from rack B, restores it on undo and drops it on redo", async () => {
            const assignment = structuredClone(liveAssignment('other-groove'));
            const revision = cleanBaseline();

            await executeAppAction({
                type: 'removeYeastProcessor',
                payload: {
                    processorId: 'other-groove',
                    expectedProcessor: { ...grooveProcessor(), id: 'other-groove' },
                    expectedIndex: 0,
                    deviceId: OTHER_DEVICE_ID,
                },
            });
            expect(liveAssignment('other-groove')).toBeUndefined();
            expect(liveAssignment('groove-1')).toBeDefined();
            expectDirtyRevision(revision);
            const undoRevision = cleanBaseline();

            await undo();
            expect(liveAssignment('other-groove')).toEqual(assignment);
            expectDirtyRevision(undoRevision);
            const redoRevision = cleanBaseline();

            await redo();
            expect(liveAssignment('other-groove')).toBeUndefined();
            expect(liveAssignment('groove-1')).toBeDefined();
            expectDirtyRevision(redoRevision);
            expect(yeastStore.value?.processors.map((processor) => processor.id)).toEqual(['groove-1', 'filter-1']);
        });
    });
});
