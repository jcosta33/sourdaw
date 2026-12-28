import { change, from, toJS, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerDeviceStateCopiers } from '#/app/registerDeviceStateCopiers';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { configureInputMonitoringProjectAccess } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    getUndoRedoHandlers,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { getMidiGrooveHandlers, getScopedGrooveConsumerId } from '#/modules/MIDI/useCases';

import { readYeastRack, setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';
import { copyYeastRack } from '../../useCases/copyYeastRack';
import { YEAST_GROOVE_OWNER_ID } from '../../useCases/getYeastGrooveAssignment';
import { getYeastHandlers } from '../../useCases/getYeastHandlers';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(async () => {}),
    getYeastRuntimeStatus: () => 'ready',
    getYeastRuntimeError: () => undefined,
}));

type RootDocument = { yeast?: unknown; grooveTemplates?: unknown };
const SOURCE_TRACK_ID = 'source-track';
const SOURCE_DEVICE_ID = 'source-yeast';
const ARP_ID = 'arp-source';
const GROOVE_A_ID = 'groove-scoped';
const GROOVE_B_ID = 'groove-legacy';

function scopedConsumerId(processorId: string): string {
    return getScopedGrooveConsumerId({ ownerId: YEAST_GROOVE_OWNER_ID, localId: processorId });
}

function assignmentFor(consumerId: string) {
    return grooveTemplateStore.value?.assignments.find(
        (assignment) => assignment.consumerType === 'yeast-processor' && assignment.consumerId === consumerId
    );
}

function grooveProcessorId(processors: ReturnType<typeof readYeastRack>['processors'], index: number): string {
    const processor = processors[index];
    if (!processor) {
        throw new Error(`The rack holds no processor at index ${index}`);
    }
    if (processor.type !== 'groove') {
        throw new Error(`The processor at index ${index} is ${processor.type}, not a groove processor`);
    }
    return processor.id;
}

async function addGrooveProcessor(
    processorId: string,
    templateId: string,
    amount: number,
    representation: 'scoped' | 'legacy' = 'scoped'
): Promise<void> {
    await executeAppAction({
        type: 'addYeastProcessor',
        payload: { processorId, type: 'groove', name: `Groove ${processorId}` },
    });
    await executeAppAction({
        type: 'assignGrooveTemplate',
        payload: {
            consumerType: 'yeast-processor',
            consumerId: representation === 'scoped' ? scopedConsumerId(processorId) : processorId,
            templateId,
            amount,
        },
    });
}

function copyTrack() {
    const copy = trackStore.value?.tracks.find((track) => track.id !== SOURCE_TRACK_ID);
    if (!copy) {
        throw new Error('The duplicate track is not in the store');
    }
    return copy;
}

function copyYeastDeviceId(): string {
    const device = copyTrack().devices.find((candidate) => candidate.type === 'yeast');
    if (!device) {
        throw new Error('The duplicate track holds no Yeast device');
    }
    return device.id;
}

describe('duplicating a track whose Yeast rack has a Groove processor', () => {
    let document: Doc<RootDocument>;
    const sourceTrack: ReturnType<typeof createTrack> = {
        ...createTrack({
            id: SOURCE_TRACK_ID,
            initialAlternativeId: 'alt-1',
            name: 'Groove track',
            kind: 'midi',
            withoutDefaultDevice: true,
        }),
        devices: [{ id: SOURCE_DEVICE_ID, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };

    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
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
        trackStore.set({ tracks: [sourceTrack], selectedTrackId: SOURCE_TRACK_ID, ghostClips: [] });
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
        registerDeviceStateCopiers();
        setArrangementEventBus({ emit: async () => {} });
        // Redo re-arms input monitoring from committed tracks; this fixture's tracks live in the store.
        configureInputMonitoringProjectAccess({
            captureRootIdentity: () => 'duplicate-track-yeast-groove-assignment',
            hasTrack: (trackId) => trackStore.value?.tracks.some((track) => track.id === trackId) ?? false,
            readTrack: (trackId) => trackStore.value?.tracks.find((track) => track.id === trackId) ?? null,
            subscribe: (listener) => trackStore.subscribe(listener),
        });
        yeastStore.hydrate();
        setActiveYeastDevice(SOURCE_DEVICE_ID);
        clearHandlerRegistry();
        registerProductionCommandHandlers([
            getArrangementHandlers(),
            getMidiGrooveHandlers(),
            getYeastHandlers(),
            getUndoRedoHandlers(),
        ]);
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: ARP_ID, type: 'arpeggiator', name: 'Arpeggiator' },
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('copies each Groove processor assignment to the copied processor id', async () => {
        await addGrooveProcessor(GROOVE_A_ID, 'swing-light', 0.6, 'scoped');
        await addGrooveProcessor(GROOVE_B_ID, 'mpc-60', 0.35, 'legacy');
        flushAutomergeStorageWrites();

        await executeAppAction({ type: 'duplicateTrack', payload: { trackId: SOURCE_TRACK_ID } });
        flushAutomergeStorageWrites();

        const sourceProcessors = readYeastRack(SOURCE_DEVICE_ID).processors;
        const copyProcessors = readYeastRack(copyYeastDeviceId()).processors;
        expect(copyProcessors.map((processor) => processor.type)).toEqual(
            sourceProcessors.map((processor) => processor.type)
        );

        const copiedA = grooveProcessorId(copyProcessors, sourceProcessors.findIndex(({ id }) => id === GROOVE_A_ID));
        const copiedB = grooveProcessorId(copyProcessors, sourceProcessors.findIndex(({ id }) => id === GROOVE_B_ID));
        expect(copiedA).not.toBe(copiedB);
        expect([copiedA, copiedB]).not.toContain(GROOVE_A_ID);
        expect([copiedA, copiedB]).not.toContain(GROOVE_B_ID);

        expect(assignmentFor(scopedConsumerId(GROOVE_A_ID))).toEqual({
            consumerType: 'yeast-processor',
            consumerId: scopedConsumerId(GROOVE_A_ID),
            templateId: 'swing-light',
            amount: 0.6,
        });
        expect(assignmentFor(scopedConsumerId(copiedA))).toEqual({
            consumerType: 'yeast-processor',
            consumerId: scopedConsumerId(copiedA),
            templateId: 'swing-light',
            amount: 0.6,
        });
        expect(assignmentFor(GROOVE_B_ID)).toEqual({
            consumerType: 'yeast-processor',
            consumerId: GROOVE_B_ID,
            templateId: 'mpc-60',
            amount: 0.35,
        });
        expect(assignmentFor(copiedB)).toEqual({
            consumerType: 'yeast-processor',
            consumerId: copiedB,
            templateId: 'mpc-60',
            amount: 0.35,
        });
        expect(
            grooveTemplateStore.value?.assignments.filter(
                (assignment) => assignment.consumerType === 'yeast-processor'
            )
        ).toHaveLength(4);

        expect(toJS(document)).toMatchObject({
            grooveTemplates: {
                assignments: {
                    [JSON.stringify(['yeast-processor', scopedConsumerId(copiedA)])]: {
                        deleted: false,
                        value: {
                            consumerType: 'yeast-processor',
                            consumerId: scopedConsumerId(copiedA),
                            templateId: 'swing-light',
                            amount: 0.6,
                        },
                    },
                    [JSON.stringify(['yeast-processor', copiedB])]: {
                        deleted: false,
                        value: {
                            consumerType: 'yeast-processor',
                            consumerId: copiedB,
                            templateId: 'mpc-60',
                            amount: 0.35,
                        },
                    },
                },
            },
        });
    });

    it('undoes the groove assignment copy with the track in one step and redoes it', async () => {
        await addGrooveProcessor(GROOVE_A_ID, 'swing-light', 0.5);
        flushAutomergeStorageWrites();
        const sourceAssignment = assignmentFor(scopedConsumerId(GROOVE_A_ID));
        const pastBefore = undoHistoryStore.value?.past.length ?? 0;

        await executeAppAction({ type: 'duplicateTrack', payload: { trackId: SOURCE_TRACK_ID } });
        flushAutomergeStorageWrites();

        const copyDeviceId = copyYeastDeviceId();
        const copiedGroove = readYeastRack(copyDeviceId).processors.find((processor) => processor.type === 'groove');
        expect(copiedGroove).toBeDefined();
        const copiedGrooveId = copiedGroove?.id ?? '';
        expect(copiedGrooveId).not.toBe(GROOVE_A_ID);
        const copiedAssignment = {
            consumerType: 'yeast-processor',
            consumerId: scopedConsumerId(copiedGrooveId),
            templateId: 'swing-light',
            amount: 0.5,
        };
        expect(assignmentFor(scopedConsumerId(copiedGrooveId))).toEqual(copiedAssignment);
        expect(undoHistoryStore.value?.past.length).toBe(pastBefore + 1);

        await undo();
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([SOURCE_TRACK_ID]);
        expect(assignmentFor(scopedConsumerId(GROOVE_A_ID))).toEqual(sourceAssignment);

        await redo();
        flushAutomergeStorageWrites();
        expect(copyYeastDeviceId()).toBe(copyDeviceId);
        expect(readYeastRack(copyDeviceId).processors.map((processor) => processor.id)).toContain(copiedGrooveId);
        expect(assignmentFor(scopedConsumerId(copiedGrooveId))).toEqual(copiedAssignment);
    });

    it('removes the copied groove assignments when the copied rack is rolled back', async () => {
        await addGrooveProcessor(GROOVE_A_ID, 'swing-light', 0.5);
        flushAutomergeStorageWrites();
        const copyDeviceId = 'copy-yeast-groove';

        const rollback = copyYeastRack(SOURCE_DEVICE_ID, copyDeviceId);
        flushAutomergeStorageWrites();
        const copyProcessors = readYeastRack(copyDeviceId).processors;
        const copiedGrooveId = grooveProcessorId(
            copyProcessors,
            copyProcessors.findIndex((processor) => processor.type === 'groove')
        );
        expect(copiedGrooveId).not.toBe(GROOVE_A_ID);
        expect(assignmentFor(scopedConsumerId(copiedGrooveId))).toEqual({
            consumerType: 'yeast-processor',
            consumerId: scopedConsumerId(copiedGrooveId),
            templateId: 'swing-light',
            amount: 0.5,
        });

        rollback();
        flushAutomergeStorageWrites();
        expect(readYeastRack(copyDeviceId).processors).toEqual([]);
        expect(assignmentFor(scopedConsumerId(copiedGrooveId))).toBeUndefined();
        expect(assignmentFor(scopedConsumerId(GROOVE_A_ID))).toEqual({
            consumerType: 'yeast-processor',
            consumerId: scopedConsumerId(GROOVE_A_ID),
            templateId: 'swing-light',
            amount: 0.5,
        });
    });
});
