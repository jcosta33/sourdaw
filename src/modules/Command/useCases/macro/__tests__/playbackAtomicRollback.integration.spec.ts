import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { type ActionHandler, type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { AppActionConflictError } from '../../../errors/AppActionExecutionError';
import { type Macro } from '../../../models/Macro';
import { createEmptyTree } from '../../../models/UndoTree';
import { clearHandlerRegistry, registerHandlerMap } from '../../../stores/handlerRegistry';
import { macroStore } from '../../../stores/macroStore';
import { undoStore } from '../../../stores/undoStore';
import { undoTreeStore } from '../../../stores/undoTree';
import { setActionHistoryMetadataPort } from '../../actionHistoryMetadataPort';
import { clearUndoHistory } from '../../clearUndoHistory';
import { executeAppAction } from '../../executeAppAction';
import { executeUserAppAction } from '../../executeUserAppAction';
import { getMacroHandlers } from '../../getMacroHandlers';
import { undo } from '../../undo';
import { undoReplayPreparationPort } from '../../undoReplayPreparationPort';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

let notifications: NotifyPayload[] = [];
let unsubscribeFromNotifications: () => void = () => undefined;

async function seedFixture(): Promise<void> {
    const track = createTrack({ id: 'track-1', name: 'Original', kind: 'midi' });
    trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    await executeAppAction({
        type: 'addClip',
        payload: {
            id: 'clip-1',
            trackId: 'track-1',
            name: 'Clip 1',
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
        },
    });
    flushAutomergeStorageWrites();
    clearUndoHistory();
}

function currentTrack() {
    const track = trackStore.value?.tracks[0];
    if (!track) {
        throw new Error('Expected track fixture');
    }
    return track;
}

describe('playMacro atomic rollback integration', () => {
    beforeEach(async () => {
        fillCommandRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('macro atomic rollback integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getMacroHandlers());
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        transportStore.set({ ...defaultTransportState });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        undoTreeStore.set({ tree: createEmptyTree(), enabled: false });
        clearUndoHistory();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        await seedFixture();
    });

    afterEach(() => {
        unsubscribeFromNotifications();
        setNotificationEventBus(null);
        clearUndoHistory();
        undoTreeStore.set({ tree: createEmptyTree(), enabled: false });
        clearHandlerRegistry();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it('rolls back step 1, restores past/future and undo tree, and warns with step and reason on mid-macro conflict', async () => {
        undoTreeStore.set({ tree: createEmptyTree(), enabled: true });

        // Create pre-macro past and future entries so we can verify both survive rollback.
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 'track-1', name: 'Renamed Before' } });
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 'track-1', name: 'Undone Future' } });
        await undo();
        flushAutomergeStorageWrites();

        const preMacroPastIds = (undoStore.value?.past ?? []).map((entry) => entry.id);
        const preMacroFutureIds = (undoStore.value?.future ?? []).map((entry) => entry.id);
        const preMacroTree = structuredClone(undoTreeStore.value);
        expect(preMacroPastIds).toHaveLength(1);
        expect(preMacroFutureIds).toHaveLength(1);
        expect(currentTrack().name).toBe('Renamed Before');

        const macro: Macro = {
            id: 'macro-rollback-1',
            name: 'Remove then loop',
            actions: [
                { type: 'removeClip', payload: { clipId: 'clip-1' } },
                { type: 'setClipLoopLength', payload: { clipId: 'clip-1', loopLength: 2 } },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [macro], recording: false, currentRecording: [] });

        await executeUserAppAction({ type: 'playMacro', payload: { macroId: macro.id } });
        flushAutomergeStorageWrites();

        expect(currentTrack().clips).toHaveLength(1);
        expect(currentTrack().clips[0]?.id).toBe('clip-1');
        expect((undoStore.value?.past ?? []).map((entry) => entry.id)).toEqual(preMacroPastIds);
        expect((undoStore.value?.future ?? []).map((entry) => entry.id)).toEqual(preMacroFutureIds);
        expect(undoTreeStore.value).toEqual(preMacroTree);

        expect(notifications).toHaveLength(1);
        expect(notifications[0]?.level).toBe('warning');
        expect(notifications[0]?.message).toContain('Step 2 of 2 (Set clip loop length)');
        expect(notifications[0]?.message).not.toBe(
            "Play macro was refused because the project can't be changed right now."
        );
    });

    it('rolls back multiple earlier steps in reverse order when step 3 fails with a reason', async () => {
        const conflictHandler: ActionHandler<Extract<AppAction, { type: 'toggleLoop' }>> = {
            undoable: false,
            describe: () => ({ label: 'Toggle loop' }),
            execute: () => {
                throw new AppActionConflictError('toggleLoop', 'Loop state is locked');
            },
        };
        registerHandlerMap({ toggleLoop: conflictHandler });

        const macro: Macro = {
            id: 'macro-rollback-3',
            name: 'Rename twice then fail',
            actions: [
                { type: 'renameTrack', payload: { trackId: 'track-1', name: 'Step 1 Name' } },
                { type: 'renameTrack', payload: { trackId: 'track-1', name: 'Step 2 Name' } },
                { type: 'toggleLoop' },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [macro], recording: false, currentRecording: [] });

        await executeUserAppAction({ type: 'playMacro', payload: { macroId: macro.id } });
        flushAutomergeStorageWrites();

        expect(currentTrack().name).toBe('Original');
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(0);
        expect(notifications).toEqual([
            {
                message: 'Play macro was refused: Step 3 of 3 (Toggle loop) failed: Loop state is locked.',
                level: 'warning',
            },
        ]);
    });

    it('reverts a fully succeeding grouped macro in one undo step', async () => {
        const macro: Macro = {
            id: 'macro-success',
            name: 'Rename twice',
            actions: [
                { type: 'renameTrack', payload: { trackId: 'track-1', name: 'First' } },
                { type: 'renameTrack', payload: { trackId: 'track-1', name: 'Second' } },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [macro], recording: false, currentRecording: [] });

        await executeUserAppAction({ type: 'playMacro', payload: { macroId: macro.id } });
        flushAutomergeStorageWrites();
        expect(currentTrack().name).toBe('Second');
        expect(notifications).toHaveLength(0);

        await undo();
        flushAutomergeStorageWrites();
        expect(currentTrack().name).toBe('Original');
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('keeps un-reverted entries on past and reports rollback failure when an earlier step has no inverse', async () => {
        const noInverseHandler: ActionHandler<Extract<AppAction, { type: 'togglePlayback' }>> = {
            undoable: true,
            describe: () => ({
                label: 'Irreversible step',
                inverseAction: null,
            }),
            execute: () => undefined,
        };
        const conflictHandler: ActionHandler<Extract<AppAction, { type: 'toggleLoop' }>> = {
            undoable: false,
            describe: () => ({ label: 'Toggle loop' }),
            execute: () => {
                throw new AppActionConflictError('toggleLoop', 'Blocked on step 2');
            },
        };
        registerHandlerMap({
            togglePlayback: noInverseHandler,
            toggleLoop: conflictHandler,
        });

        const macro: Macro = {
            id: 'macro-partial-rollback',
            name: 'Irreversible then conflict',
            actions: [{ type: 'togglePlayback' }, { type: 'toggleLoop' }],
            createdAt: 0,
        };
        macroStore.set({ macros: [macro], recording: false, currentRecording: [] });

        await executeUserAppAction({ type: 'playMacro', payload: { macroId: macro.id } });

        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.past[0]?.label).toBe('Irreversible step');
        expect(notifications).toEqual([
            {
                message:
                    'Play macro was refused: Step 2 of 2 (Toggle loop) failed: Blocked on step 2; could not roll back earlier steps (Irreversible step: no inverse command to replay).',
                level: 'warning',
            },
        ]);
    });

    it('partially rolls back step 2 while keeping irreversible step 1 and positioning the undo tree on step 1', async () => {
        undoTreeStore.set({ tree: createEmptyTree(), enabled: true });

        const noInverseHandler: ActionHandler<Extract<AppAction, { type: 'togglePlayback' }>> = {
            undoable: true,
            describe: () => ({
                label: 'Irreversible step',
                inverseAction: null,
            }),
            execute: () => undefined,
        };
        const conflictHandler: ActionHandler<Extract<AppAction, { type: 'toggleLoop' }>> = {
            undoable: false,
            describe: () => ({ label: 'Toggle loop' }),
            execute: () => {
                throw new AppActionConflictError('toggleLoop', 'Blocked on step 3');
            },
        };
        registerHandlerMap({
            togglePlayback: noInverseHandler,
            toggleLoop: conflictHandler,
        });

        const macro: Macro = {
            id: 'macro-partial-3-step',
            name: 'Irreversible then rename then conflict',
            actions: [
                { type: 'togglePlayback' },
                { type: 'renameTrack', payload: { trackId: 'track-1', name: 'Step 2 Name' } },
                { type: 'toggleLoop' },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [macro], recording: false, currentRecording: [] });

        await executeUserAppAction({ type: 'playMacro', payload: { macroId: macro.id } });
        flushAutomergeStorageWrites();

        expect(currentTrack().name).toBe('Original');
        expect(undoStore.value?.past).toHaveLength(1);
        const step1Entry = undoStore.value?.past[0];
        expect(step1Entry?.label).toBe('Irreversible step');
        const currentNodeId = undoTreeStore.value?.tree.currentNodeId;
        expect(currentNodeId).not.toBeNull();
        expect(undoTreeStore.value?.tree.nodes[currentNodeId!]?.entry.id).toBe(step1Entry?.id);
        expect(notifications).toEqual([
            {
                message:
                    'Play macro was refused: Step 3 of 3 (Toggle loop) failed: Blocked on step 3; could not roll back earlier steps (Irreversible step: no inverse command to replay).',
                level: 'warning',
            },
        ]);
    });

    it('rolls back a singleton step when a later macro step conflicts', async () => {
        const priorLoopLength = currentTrack().clips[0]?.loopLength;
        const conflictHandler: ActionHandler<Extract<AppAction, { type: 'toggleLoop' }>> = {
            undoable: false,
            describe: () => ({ label: 'Toggle loop' }),
            execute: () => {
                expect(currentTrack().clips[0]?.loopLength).toBe(2);
                expect(undoStore.value?.past).toHaveLength(1);
                throw new AppActionConflictError('toggleLoop', 'Loop state is locked');
            },
        };
        registerHandlerMap({ toggleLoop: conflictHandler });

        const macro: Macro = {
            id: 'macro-singleton-rollback',
            name: 'Singleton loop length then conflict',
            actions: [
                { type: 'setClipLoopLength', payload: { clipId: 'clip-1', loopLength: 2 } },
                { type: 'toggleLoop' },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [macro], recording: false, currentRecording: [] });

        await executeUserAppAction({ type: 'playMacro', payload: { macroId: macro.id } });
        flushAutomergeStorageWrites();

        expect(currentTrack().clips[0]?.loopLength).toBe(priorLoopLength);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(notifications).toEqual([
            {
                message: 'Play macro was refused: Step 2 of 2 (Toggle loop) failed: Loop state is locked.',
                level: 'warning',
            },
        ]);
    });

    it('reports replay preparation refusal without swallowing the step refusal when rollback preparation is blocked', async () => {
        const conflictHandler: ActionHandler<Extract<AppAction, { type: 'toggleLoop' }>> = {
            undoable: false,
            describe: () => ({ label: 'Toggle loop' }),
            execute: () => {
                throw new AppActionConflictError('toggleLoop', 'Loop state is locked');
            },
        };
        registerHandlerMap({ toggleLoop: conflictHandler });

        const macro: Macro = {
            id: 'macro-prep-refused',
            name: 'Rename then conflict with refused rollback',
            actions: [
                { type: 'renameTrack', payload: { trackId: 'track-1', name: 'Step 1 Name' } },
                { type: 'toggleLoop' },
            ],
            createdAt: 0,
        };
        macroStore.set({ macros: [macro], recording: false, currentRecording: [] });

        undoReplayPreparationPort.setProvider(() =>
            Promise.resolve({ status: 'refused', reason: 'Audio recording is active' })
        );
        try {
            await executeUserAppAction({ type: 'playMacro', payload: { macroId: macro.id } });
        } finally {
            undoReplayPreparationPort.setProvider(() => null);
        }

        expect(undoStore.value?.past).toHaveLength(1);
        expect(notifications).toContainEqual({
            message:
                'Play macro was refused: Step 2 of 2 (Toggle loop) failed: Loop state is locked; could not roll back earlier steps (Audio recording is active).',
            level: 'warning',
        });
    });
});
