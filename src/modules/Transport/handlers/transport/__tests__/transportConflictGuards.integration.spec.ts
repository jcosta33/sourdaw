import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, executeAppActionBatch, redo, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { defaultTransportState, transportStore } from '../../../stores/transportStore';
import { getTransportHandlers } from '../../../useCases/getTransportHandlers';
import { setLoopEnabled } from '../../../useCases/transportControls/setLoopEnabled';
import { setMetronomeEnabled } from '../../../useCases/transportControls/setMetronomeEnabled';
import { setMetronomeVolume } from '../../../useCases/transportControls/setMetronomeVolume';

type RootDocument = {
    transport?: {
        isLooping: boolean;
        loopStart: number;
        loopEnd: number;
        metronomeEnabled: boolean;
        metronomeVolume: number;
        timeSignatureNumerator: number;
        timeSignatureDenominator: number;
        punchInEnabled: boolean;
        punchInBeat: number;
        punchOutBeat: number;
    };
};

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

let notifications: NotifyPayload[] = [];
let unsubscribeFromNotifications: () => void = () => undefined;

function readCrdtTransport() {
    flushAutomergeStorageWrites();
    return getCrdtDoc<RootDocument>('root')?.transport;
}

describe('Transport undo conflict guards and grouped replay', () => {
    beforeEach(() => {
        Container.clear();
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('transport conflict guards');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        const bus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = bus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(bus);
        clearUndoHistory();
        transportStore.set({
            ...defaultTransportState,
            loopStart: 0,
            loopEnd: 8,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.4,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            punchInEnabled: false,
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        configureAutomergeStoragePort(null);
        Container.clear();
        removeCrdtDoc('root');
    });

    it('conflicts on undo/redo when a collaborator diverges setLoopEnabled, setMetronomeEnabled, and setMetronomeVolume', async () => {
        await executeAppAction({ type: 'setLoopEnabled', payload: { enabled: true } });
        expect(transportStore.value?.isLooping).toBe(true);
        expect(readCrdtTransport()?.isLooping).toBe(true);

        // Collaborator reverts isLooping to false before undo.
        setLoopEnabled(false);
        const loopUndo = await undo({ stepOverConflicts: false });
        expect(loopUndo.headConsumed).toBe(false);
        expect(transportStore.value?.isLooping).toBe(false);
        expect(readCrdtTransport()?.isLooping).toBe(false);
        expect(undoStore.value?.past).toHaveLength(1);

        // Restore expected state so undo completes, then diverge before redo.
        setLoopEnabled(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(transportStore.value?.isLooping).toBe(false);
        setLoopEnabled(true);
        await redo();
        expect(transportStore.value?.isLooping).toBe(true);
        expect(undoStore.value?.future).toHaveLength(1);
        setLoopEnabled(false);
        await redo();
        expect(transportStore.value?.isLooping).toBe(true);
        expect(undoStore.value?.future).toHaveLength(0);

        // Metronome enabled conflict on undo/redo.
        await executeAppAction({ type: 'setMetronomeEnabled', payload: { enabled: true } });
        setMetronomeEnabled(false);
        expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(false);
        expect(transportStore.value?.metronomeEnabled).toBe(false);
        expect(readCrdtTransport()?.metronomeEnabled).toBe(false);
        setMetronomeEnabled(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(transportStore.value?.metronomeEnabled).toBe(false);
        setMetronomeEnabled(true);
        await redo();
        expect(transportStore.value?.metronomeEnabled).toBe(true);
        expect(readCrdtTransport()?.metronomeEnabled).toBe(true);
        expect(undoStore.value?.future).toHaveLength(1);

        // Metronome volume conflict on undo/redo.
        await executeAppAction({ type: 'setMetronomeVolume', payload: { volume: 0.8 } });
        setMetronomeVolume(0.2);
        expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(false);
        expect(transportStore.value?.metronomeVolume).toBe(0.2);
        expect(readCrdtTransport()?.metronomeVolume).toBe(0.2);
        setMetronomeVolume(0.8);
        expect((await undo()).headConsumed).toBe(true);
        expect(transportStore.value?.metronomeVolume).toBe(0.4);
        setMetronomeVolume(0.9);
        await redo();
        expect(transportStore.value?.metronomeVolume).toBe(0.9);
        expect(readCrdtTransport()?.metronomeVolume).toBe(0.9);
        expect(undoStore.value?.future).toHaveLength(1);
    });

    it('undoes and redoes toggleMetronome through guarded setMetronomeEnabled and refuses diverged undo', async () => {
        await executeAppAction({ type: 'toggleMetronome', payload: undefined });
        expect(transportStore.value?.metronomeEnabled).toBe(true);
        expect(readCrdtTransport()?.metronomeEnabled).toBe(true);
        expect(undoStore.value?.past).toHaveLength(1);

        setMetronomeEnabled(false);
        expect((await undo()).headConsumed).toBe(false);
        expect(transportStore.value?.metronomeEnabled).toBe(false);
        expect(readCrdtTransport()?.metronomeEnabled).toBe(false);

        setMetronomeEnabled(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(transportStore.value?.metronomeEnabled).toBe(false);
        expect(readCrdtTransport()?.metronomeEnabled).toBe(false);

        await redo();
        expect(transportStore.value?.metronomeEnabled).toBe(true);
        expect(readCrdtTransport()?.metronomeEnabled).toBe(true);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
    });

    it('replays grouped batches using prefix-projected inverses across store and CRDT authority', async () => {
        const result = await executeAppActionBatch(
            [
                { type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } },
                { type: 'setTimeSignature', payload: { numerator: 6, denominator: 8 } },
                { type: 'setMetronomeEnabled', payload: { enabled: true } },
                { type: 'setMetronomeEnabled', payload: { enabled: false } },
                { type: 'setMetronomeEnabled', payload: { enabled: true } },
                { type: 'setPunchEnabled', payload: { enabled: true } },
                { type: 'setPunchEnabled', payload: { enabled: false } },
                { type: 'setPunchEnabled', payload: { enabled: true } },
                { type: 'setLoopEnabled', payload: { enabled: true } },
                { type: 'setLoopEnabled', payload: { enabled: false } },
                { type: 'setLoopEnabled', payload: { enabled: true } },
            ],
            { groupId: 'grouped-transport-conflict-guards' }
        );

        expect(result.status === 'rejected' ? result.reason : result.status).toBe('committed');
        const pastEntries = undoHistoryStore.value?.past ?? [];
        expect(pastEntries).toHaveLength(11);
        const recorded = pastEntries.map((entry) => {
            if (entry.kind !== 'action') {
                throw new Error('Expected action undo entries');
            }
            return { inverseAction: entry.inverseAction, redoAction: entry.redoAction };
        });
        expect(recorded[1]).toEqual({
            inverseAction: {
                type: 'setTimeSignature',
                payload: { numerator: 3, denominator: 4, expectedNumerator: 6, expectedDenominator: 8 },
            },
            redoAction: {
                type: 'setTimeSignature',
                payload: { numerator: 6, denominator: 8, expectedNumerator: 3, expectedDenominator: 4 },
            },
        });
        expect(recorded[3]).toEqual({
            inverseAction: { type: 'setMetronomeEnabled', payload: { enabled: true, expectedEnabled: false } },
            redoAction: { type: 'setMetronomeEnabled', payload: { enabled: false, expectedEnabled: true } },
        });
        expect(recorded[4]).toEqual({
            inverseAction: { type: 'setMetronomeEnabled', payload: { enabled: false, expectedEnabled: true } },
            redoAction: { type: 'setMetronomeEnabled', payload: { enabled: true, expectedEnabled: false } },
        });
        expect(recorded[6]).toEqual({
            inverseAction: { type: 'setPunchEnabled', payload: { enabled: true, expectedEnabled: false } },
            redoAction: { type: 'setPunchEnabled', payload: { enabled: false, expectedEnabled: true } },
        });
        expect(recorded[7]).toEqual({
            inverseAction: { type: 'setPunchEnabled', payload: { enabled: false, expectedEnabled: true } },
            redoAction: { type: 'setPunchEnabled', payload: { enabled: true, expectedEnabled: false } },
        });
        expect(recorded[9]).toEqual({
            inverseAction: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: false } },
            redoAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: true } },
        });
        expect(recorded[10]).toEqual({
            inverseAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: true } },
            redoAction: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: false } },
        });

        const expectedAfter = {
            timeSignatureNumerator: 6,
            timeSignatureDenominator: 8,
            metronomeEnabled: true,
            punchInEnabled: true,
            loopStart: 0,
            loopEnd: 8,
            isLooping: true,
        };
        const expectedBefore = {
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            metronomeEnabled: false,
            punchInEnabled: false,
            loopStart: 0,
            loopEnd: 8,
            isLooping: false,
        };

        expect(transportStore.value).toMatchObject(expectedAfter);
        expect(readCrdtTransport()).toMatchObject(expectedAfter);

        await undo();
        expect(transportStore.value).toMatchObject(expectedBefore);
        expect(readCrdtTransport()).toMatchObject(expectedBefore);

        await redo();
        expect(transportStore.value).toMatchObject(expectedAfter);
        expect(readCrdtTransport()).toMatchObject(expectedAfter);
    });

    it.each([
        { label: 'grouped batch', options: { groupId: 'empty-loop-group' } },
        { label: 'atomic compensated batch', options: { groupId: 'empty-loop-atomic', requireCompensation: true } },
    ])(
        'commits, undoes, and redoes [setTimeSignature(3/4), setLoopEnabled(true)] on an empty 0..0 loop region ($label)',
        async ({ options }) => {
            transportStore.set({
                ...defaultTransportState,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                loopStart: 0,
                loopEnd: 0,
                isLooping: false,
            });
            flushAutomergeStorageWrites();

            const result = await executeAppActionBatch(
                [
                    { type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } },
                    { type: 'setLoopEnabled', payload: { enabled: true } },
                ],
                options
            );
            expect(result.status === 'rejected' ? result.reason : result.status).toBe('committed');

            const expectedAfter = {
                timeSignatureNumerator: 3,
                timeSignatureDenominator: 4,
                loopStart: 0,
                loopEnd: 3,
                isLooping: true,
            };
            const expectedBefore = {
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                loopStart: 0,
                loopEnd: 0,
                isLooping: false,
            };
            expect(transportStore.value).toMatchObject(expectedAfter);
            expect(readCrdtTransport()).toMatchObject(expectedAfter);

            await undo();
            expect(transportStore.value).toMatchObject(expectedBefore);
            expect(readCrdtTransport()).toMatchObject(expectedBefore);

            await redo();
            expect(transportStore.value).toMatchObject(expectedAfter);
            expect(readCrdtTransport()).toMatchObject(expectedAfter);
        }
    );

    it('conflicts (rather than rejects) on a diverged guarded setLoopEnabled under requireCompensation', async () => {
        transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 8, isLooping: true });
        flushAutomergeStorageWrites();

        const result = await executeAppActionBatch(
            [{ type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: false } }],
            { requireCompensation: true }
        );
        expect(result.status).toBe('conflicted');
        expect(transportStore.value).toMatchObject({ loopStart: 0, loopEnd: 8, isLooping: true });
        expect(readCrdtTransport()).toMatchObject({ loopStart: 0, loopEnd: 8, isLooping: true });
    });

    it('commits idempotent [setLoopEnabled(false), setLoopEnabled(false)] under requireCompensation', async () => {
        transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 8, isLooping: true });
        flushAutomergeStorageWrites();

        const result = await executeAppActionBatch(
            [
                { type: 'setLoopEnabled', payload: { enabled: false } },
                { type: 'setLoopEnabled', payload: { enabled: false } },
            ],
            { groupId: 'idempotent-loop-atomic', requireCompensation: true }
        );
        expect(result.status === 'rejected' ? result.reason : result.status).toBe('committed');
        expect(transportStore.value).toMatchObject({ loopStart: 0, loopEnd: 8, isLooping: false });
        expect(readCrdtTransport()).toMatchObject({ loopStart: 0, loopEnd: 8, isLooping: false });
    });

    it('admits guarded restorePunchRegion compensation inside an atomic batch', async () => {
        transportStore.set({ ...defaultTransportState, punchInBeat: 4, punchOutBeat: 12 });
        flushAutomergeStorageWrites();

        const result = await executeAppActionBatch([{ type: 'setPunchIn', payload: { beat: 6 } }], {
            groupId: 'punch-atomic',
            requireCompensation: true,
        });
        expect(result.status === 'rejected' ? result.reason : result.status).toBe('committed');
        expect(transportStore.value).toMatchObject({ punchInBeat: 6, punchOutBeat: 12 });
        expect(readCrdtTransport()).toMatchObject({ punchInBeat: 6, punchOutBeat: 12 });

        await undo();
        expect(transportStore.value).toMatchObject({ punchInBeat: 4, punchOutBeat: 12 });
        expect(readCrdtTransport()).toMatchObject({ punchInBeat: 4, punchOutBeat: 12 });

        await redo();
        expect(transportStore.value).toMatchObject({ punchInBeat: 6, punchOutBeat: 12 });
        expect(readCrdtTransport()).toMatchObject({ punchInBeat: 6, punchOutBeat: 12 });
    });

    it('projects prior setLoopRegion, setTimeSignature, and toggleMetronome actions when describing guarded inverses', () => {
        const handlers = getTransportHandlers();
        const enableLoopAction = { type: 'setLoopEnabled' as const, payload: { enabled: true } };
        const loopActions = [
            { type: 'setTimeSignature' as const, payload: { numerator: 6, denominator: 8 } },
            { type: 'setLoopRegion' as const, payload: { startBeat: 0, endBeat: 0 } },
            enableLoopAction,
        ];
        expect(handlers.setLoopEnabled.describe(enableLoopAction, { actions: loopActions, actionIndex: 2 })).toEqual({
            label: 'Enable loop',
            inverseAction: {
                type: 'restoreLoopRegion',
                payload: {
                    expected: { loopStart: 0, loopEnd: 3, isLooping: true },
                    replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                },
            },
            redoAction: {
                type: 'restoreLoopRegion',
                payload: {
                    expected: { loopStart: 0, loopEnd: 0, isLooping: false },
                    replacement: { loopStart: 0, loopEnd: 3, isLooping: true },
                },
            },
        });

        const metroActions = [
            { type: 'toggleMetronome' as const, payload: undefined },
            { type: 'toggleMetronome' as const, payload: undefined },
        ];
        expect(handlers.toggleMetronome.describe(metroActions[1]!, { actions: metroActions, actionIndex: 1 })).toEqual({
            label: 'Disable metronome',
            inverseAction: { type: 'setMetronomeEnabled', payload: { enabled: true, expectedEnabled: false } },
            redoAction: { type: 'setMetronomeEnabled', payload: { enabled: false, expectedEnabled: true } },
        });
    });

    it('steps over a diverged flagged undo entry onto the flagged entry beneath it', async () => {
        await executeAppAction({ type: 'setMetronomeEnabled', payload: { enabled: true } });
        await executeAppAction({ type: 'setLoopEnabled', payload: { enabled: true } });
        setLoopEnabled(false);

        const firstUndo = await undo();
        expect(firstUndo.headConsumed).toBe(false);
        expect(notifications.map((notification) => notification.message)).toEqual([
            'Cannot undo "Enable loop": project state has changed',
            'Skipped "Enable loop": project state has changed; undid "Enable metronome"',
        ]);
        expect(transportStore.value?.isLooping).toBe(false);
        expect(transportStore.value?.metronomeEnabled).toBe(false);
        expect(readCrdtTransport()?.metronomeEnabled).toBe(false);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);
    });
});
