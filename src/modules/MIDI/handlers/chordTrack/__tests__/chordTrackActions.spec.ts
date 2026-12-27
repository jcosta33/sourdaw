import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, executeAppActionBatch, redo, undo } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { chordTrackStore, type ChordTrackState } from '../../../stores/chordTrackStore';
import { getChordTrackHandlers } from '../../../useCases/getChordTrackHandlers';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const beforeState: ChordTrackState = {
    enabled: true,
    events: [{ id: 'chord-a', beat: 4, root: 0, quality: 'major', duration: 2 }],
};

const mutationCases = [
    { type: 'addChordEvent', payload: { eventId: 'chord-c', beat: 2, root: 5, quality: 'minor', duration: 4 } },
    { type: 'moveChordEvent', payload: { eventId: 'chord-a', beat: 1 } },
    { type: 'updateChordEvent', payload: { eventId: 'chord-a', root: 14, quality: 'min9', duration: 0.1 } },
    { type: 'removeChordEvent', payload: { eventId: 'chord-a' } },
    { type: 'toggleChordTrack', payload: { enabled: false } },
    { type: 'clearChordTrack' },
] satisfies AppAction[];

describe('chord-track action authority', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getChordTrackHandlers());
        clearUndoHistory();
        chordTrackStore.set(structuredClone(beforeState));
    });

    afterEach(() => {
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        clearUndoHistory();
        clearHandlerRegistry();
    });

    it.each(mutationCases)('$type restores exact state on undo and redo', async (action) => {
        await executeAppAction(action);
        const expected = structuredClone(chordTrackStore.value);
        expect(expected).not.toEqual(beforeState);
        await undo();
        expect(chordTrackStore.value).toEqual(beforeState);
        await redo();
        expect(chordTrackStore.value).toEqual(expected);
    });

    it('describes a grouped move from the batch prefix so grouped undo and redo replay the whole group', async () => {
        await expect(
            executeAppActionBatch(
                [
                    { type: 'moveChordEvent', payload: { eventId: 'chord-a', beat: 8 } },
                    { type: 'moveChordEvent', payload: { eventId: 'chord-a', beat: 1 } },
                ],
                { groupId: 'chord-move-group', groupLabel: 'Move chord twice' }
            )
        ).resolves.toMatchObject({ status: 'committed' });
        const after = structuredClone(chordTrackStore.value);
        expect(after?.events[0]?.beat).toBe(1);

        await undo();
        expect(chordTrackStore.value).toEqual(beforeState);

        await redo();
        expect(chordTrackStore.value).toEqual(after);
    });

    it('describes a grouped update from the batch prefix so grouped undo and redo replay the whole group', async () => {
        await expect(
            executeAppActionBatch(
                [
                    { type: 'updateChordEvent', payload: { eventId: 'chord-a', root: 2 } },
                    { type: 'updateChordEvent', payload: { eventId: 'chord-a', root: 5 } },
                ],
                { groupId: 'chord-update-group', groupLabel: 'Update chord twice' }
            )
        ).resolves.toMatchObject({ status: 'committed' });
        const after = structuredClone(chordTrackStore.value);
        expect(after?.events[0]?.root).toBe(5);

        await undo();
        expect(chordTrackStore.value).toEqual(beforeState);

        await redo();
        expect(chordTrackStore.value).toEqual(after);
    });

    it.each([{ type: 'toggleChordTrack' }] satisfies AppAction[])(
        'replays a saved toggle that states no wanted value as a flip with an exact undo and redo',
        async (saved) => {
            await executeAppAction(structuredClone(saved));
            expect(chordTrackStore.value).toEqual({ ...beforeState, enabled: false });

            await executeAppAction(structuredClone(saved));
            expect(chordTrackStore.value).toEqual(beforeState);

            await undo();
            expect(chordTrackStore.value).toEqual({ ...beforeState, enabled: false });
            await redo();
            expect(chordTrackStore.value).toEqual(beforeState);

            await undo();
            await undo();
            expect(chordTrackStore.value).toEqual(beforeState);
            await redo();
            expect(chordTrackStore.value).toEqual({ ...beforeState, enabled: false });
        }
    );

    it('refuses to redo a clear over a chord a collaborator added after the undo', async () => {
        await executeAppAction({ type: 'clearChordTrack' });
        await undo();
        const collaboratorChord = { id: 'chord-collab', beat: 8, root: 7, quality: 'major' as const, duration: 4 };
        chordTrackStore.set({
            enabled: true,
            events: [...structuredClone(beforeState.events), collaboratorChord],
        });
        const edited = structuredClone(chordTrackStore.value);

        await redo();

        expect(chordTrackStore.value).toEqual(edited);
    });

    it('labels the effective disabling toggle and skips explicit same-state toggles', async () => {
        await executeAppAction({ type: 'toggleChordTrack', payload: { enabled: false } });
        expect(undoStore.value?.past.at(-1)?.label).toBe('Disable chord track');

        const undoCount = undoStore.value?.past.length;
        await executeAppAction({ type: 'toggleChordTrack', payload: { enabled: false } });
        expect(undoStore.value?.past).toHaveLength(undoCount ?? 0);
    });

    it.each([
        { label: 'stale move', action: { type: 'moveChordEvent', payload: { eventId: 'missing', beat: 8 } } },
        { label: 'same beat', action: { type: 'moveChordEvent', payload: { eventId: 'chord-a', beat: 4 } } },
        { label: 'stale update', action: { type: 'updateChordEvent', payload: { eventId: 'missing', root: 2 } } },
        {
            label: 'same root, quality, and duration',
            action: {
                type: 'updateChordEvent',
                payload: { eventId: 'chord-a', root: 0, quality: 'major', duration: 2 },
            },
        },
        { label: 'stale remove', action: { type: 'removeChordEvent', payload: { eventId: 'missing' } } },
    ] satisfies Array<{ action: AppAction; label: string }>)(
        '$label is a no-op before record or write',
        async ({ action }) => {
            macroStore.set({ macros: [], recording: true, currentRecording: [] });
            const before = chordTrackStore.value;
            const undoCount = undoStore.value?.past.length ?? 0;

            await executeAppAction(action);

            expect(chordTrackStore.value).toBe(before);
            expect(undoStore.value?.past).toHaveLength(undoCount);
            expect(macroStore.value?.currentRecording).toEqual([]);
        }
    );
});
