import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    revertAction,
    setActionHistoryMetadataPort,
    syncActionReplayMetadata,
    undo,
} from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    clearActionHistory,
    createCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    subscribeToPublishedActionHistory,
} from '#/modules/CrdtDocument/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { markerStore } from '../../../stores/markerStore';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

// Reverting from Action History runs the recorded inverse as a new edit, so Undo must take the
// revert back and not reach past it. Real handlers, stores, dispatch.

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const INTRO = { id: 's1', startBeat: 0, endBeat: 16, name: 'Intro', color: '#111111' };
const VERSE = { id: 's2', startBeat: 20, endBeat: 32, name: 'Verse', color: '#222222' };

const introBeats = () => {
    const section = markerStore.value?.sections.find((row) => row.id === INTRO.id);
    return { startBeat: section?.startBeat, endBeat: section?.endBeat };
};

async function revertRecorded(actionKind: string): Promise<void> {
    const entry = actionHistoryStore.value?.entries.find((item) => item.actionKind === actionKind);
    if (!entry) {
        throw new Error(`Expected ${actionKind} in the action history`);
    }
    await expect(revertAction(entry.id)).resolves.toEqual({ status: 'executed' });
}

describe('undo after reverting a section edit from Action History', () => {
    let unsubscribeFromHistory: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('revert section resize undo integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            recordBatch: recordActionHistoryEntries,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        unsubscribeFromHistory = subscribeToPublishedActionHistory({
            onHistory: syncActionReplayMetadata,
            onRootReplaced: resetActionReplayAuthority,
        });
        markerStore.set({ markers: [], sections: structuredClone([INTRO, VERSE]) });
    });

    afterEach(() => {
        unsubscribeFromHistory();
        unsubscribeFromHistory = () => undefined;
        clearActionHistory();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        markerStore.set({ markers: [], sections: [] });
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('brings the resized span back on undo and restores the original again on redo', async () => {
        await executeAppAction({ type: 'resizeSection', payload: { sectionId: 's1', startBeat: 4, endBeat: 12 } });
        await revertRecorded('resizeSection');
        expect(introBeats()).toEqual({ startBeat: 0, endBeat: 16 });
        expect(undoHistoryStore.value?.past).toHaveLength(2);

        await undo({ stepOverConflicts: false });
        expect(introBeats()).toEqual({ startBeat: 4, endBeat: 12 });
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        await redo();
        expect(introBeats()).toEqual({ startBeat: 0, endBeat: 16 });
        expect(undoHistoryStore.value?.past).toHaveLength(2);
    });

    it('takes back the revert and leaves a later rename of another section in place', async () => {
        await executeAppAction({ type: 'resizeSection', payload: { sectionId: 's1', startBeat: 4, endBeat: 12 } });
        await executeAppAction({ type: 'renameSection', payload: { sectionId: 's2', name: 'Hook' } });
        await revertRecorded('resizeSection');

        await undo({ stepOverConflicts: false });

        expect(introBeats()).toEqual({ startBeat: 4, endBeat: 12 });
        expect(markerStore.value?.sections.find((row) => row.id === VERSE.id)?.name).toBe('Hook');
    });

    it('brings a reordered pair with a gap back after its revert is undone', async () => {
        await executeAppAction({ type: 'reorderSection', payload: { sectionId: 's1', direction: 'right' } });
        const reordered = markerStore.value?.sections;
        await revertRecorded('reorderSection');
        expect(markerStore.value?.sections).toEqual([INTRO, VERSE]);

        await undo({ stepOverConflicts: false });

        expect(markerStore.value?.sections).toEqual(reordered);
    });
});
