import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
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

import { markerStore } from '../../../stores/markerStore';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

// Markers and sections keep fractional beats, so undo and redo of a move or resize must put
// back the exact beats. Real handlers, stores, dispatch.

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

type SectionRow = { id: string; name: string; color: string; startBeat: number; endBeat: number };

async function addSections(rows: readonly SectionRow[]): Promise<void> {
    for (const row of rows) {
        await executeAppAction({
            type: 'addSection',
            payload: {
                sectionId: row.id,
                name: row.name,
                color: row.color,
                startBeat: row.startBeat,
                endBeat: row.endBeat,
            },
        });
    }
}

async function addSection(startBeat: number, endBeat: number): Promise<void> {
    await addSections([{ id: 'section-1', name: 'Verse', color: '#aa0000', startBeat, endBeat }]);
}

const markerBeat = () => markerStore.value?.markers[0]?.beat;

const sectionBeats = () => {
    const section = markerStore.value?.sections[0];
    return { startBeat: section?.startBeat, endBeat: section?.endBeat };
};

describe('marker and section move and resize keep exact beats', () => {
    beforeEach(() => {
        Container.clear();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('marker and section move undo beats integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        markerStore.set({ markers: [], sections: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        markerStore.set({ markers: [], sections: [] });
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('returns a moved marker to its fractional beat on undo and moves it again on redo', async () => {
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'marker-1', beat: 2.5, name: 'Drop' },
        });
        await executeAppAction({ type: 'moveMarker', payload: { markerId: 'marker-1', beat: 10 } });

        await undo();
        expect(markerBeat()).toBe(2.5);

        await redo();
        expect(markerBeat()).toBe(10);

        await undo();
        expect(markerBeat()).toBe(2.5);
    });

    it('restores the fractional beats of a moved section on undo and moves it again on redo', async () => {
        await addSection(2.5, 10.25);
        await executeAppAction({ type: 'moveSection', payload: { sectionId: 'section-1', startBeat: 4 } });
        const moved = sectionBeats();
        expect(moved.startBeat).toBe(4);

        await undo();
        expect(sectionBeats()).toEqual({ startBeat: 2.5, endBeat: 10.25 });

        await redo();
        expect(sectionBeats()).toEqual(moved);

        await undo();
        expect(sectionBeats()).toEqual({ startBeat: 2.5, endBeat: 10.25 });
    });

    it("keeps a collaborator's new section length when a move is undone", async () => {
        await addSection(2.5, 10.25);
        await executeAppAction({ type: 'moveSection', payload: { sectionId: 'section-1', startBeat: 8 } });
        const current = markerStore.value;
        if (!current) {
            throw new Error('expected marker store to be initialized');
        }
        markerStore.set({
            ...current,
            sections: current.sections.map((section) => ({ ...section, endBeat: section.endBeat + 4 })),
        });

        await undo({ stepOverConflicts: false });

        expect(sectionBeats()).toEqual({ startBeat: 2.5, endBeat: 14.25 });
    });

    it('restores the fractional beats of a resized section on undo and resizes it again on redo', async () => {
        await addSection(2.5, 10.25);
        await executeAppAction({
            type: 'resizeSection',
            payload: { sectionId: 'section-1', startBeat: 4, endBeat: 20 },
        });

        await undo();
        expect(sectionBeats()).toEqual({ startBeat: 2.5, endBeat: 10.25 });

        await redo();
        expect(sectionBeats()).toEqual({ startBeat: 4, endBeat: 20 });

        await undo();
        expect(sectionBeats()).toEqual({ startBeat: 2.5, endBeat: 10.25 });
    });

    it('restores a section shorter than the resize minimum on undo', async () => {
        await addSection(4, 6);
        await executeAppAction({
            type: 'resizeSection',
            payload: { sectionId: 'section-1', startBeat: 4, endBeat: 12 },
        });

        await undo();

        expect(sectionBeats()).toEqual({ startBeat: 4, endBeat: 6 });
    });

    it('leaves a fractional end alone when only the start edge is resized', async () => {
        await addSection(2, 10.5);

        await executeAppAction({
            type: 'resizeSection',
            payload: { sectionId: 'section-1', startBeat: 4, endBeat: 10.5 },
        });

        expect(sectionBeats()).toEqual({ startBeat: 4, endBeat: 10.5 });
    });

    it('keeps every section, its order, name and color when a middle move is undone', async () => {
        await addSections([
            { id: 'section-a', name: 'Intro', color: '#aa0000', startBeat: 0, endBeat: 8 },
            { id: 'section-b', name: 'Verse', color: '#00aa00', startBeat: 8.5, endBeat: 16.25 },
            { id: 'section-c', name: 'Chorus', color: '#0000aa', startBeat: 24, endBeat: 32 },
        ]);
        const before = markerStore.value?.sections;

        await executeAppAction({ type: 'moveSection', payload: { sectionId: 'section-b', startBeat: 40 } });
        await undo();

        expect(markerStore.value?.sections).toEqual(before);
    });

    it('stores a fractional marker move as given and clamps a negative one to 0', async () => {
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'marker-1', beat: 2, name: 'Drop' },
        });

        await executeAppAction({ type: 'moveMarker', payload: { markerId: 'marker-1', beat: 10.25 } });
        expect(markerBeat()).toBe(10.25);

        await executeAppAction({ type: 'moveMarker', payload: { markerId: 'marker-1', beat: -5 } });
        expect(markerBeat()).toBe(0);
    });
});
