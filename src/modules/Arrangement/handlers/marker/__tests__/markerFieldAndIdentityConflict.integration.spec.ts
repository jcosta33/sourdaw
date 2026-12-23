import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { markerStore } from '#/modules/Arrangement/stores';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { MARKER_COLOR_PRESETS, SECTION_COLORS } from '../../../models/ColorPalette';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type RootDocument = {
    markers?: {
        markers: Array<{ id: string; beat: number; name: string; color: string }>;
        sections: Array<{ id: string; startBeat: number; endBeat: number; name: string; color: string }>;
    };
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function rootDocument(): Automerge.Doc<RootDocument> {
    const doc = getCrdtDoc<RootDocument>('root');
    if (!doc) {
        throw new Error('Expected root CRDT document');
    }
    return doc;
}

function applyPeerChange(change: (doc: RootDocument) => void): void {
    const current = rootDocument();
    const peer = Automerge.change(Automerge.clone(current), change);
    replaceCrdtDocInLineage({ id: 'root', doc: Automerge.merge(Automerge.clone(current), peer) });
    markerStore.hydrate();
}

describe('marker and section field/identity conflict guards', () => {
    let notifications: NotifyPayload[];

    beforeEach(() => {
        fillCommandRegisteredPorts();
        notifications = [];
        const bus = createEventBus<NotificationEvents>();
        bus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        Container.clear();
        setNotificationEventBus(bus);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('marker field and identity conflict integration');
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

    it('refuses addMarker undo when a peer renamed the marker, and refuses redo when a peer re-created its id', async () => {
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'm1', beat: 4, name: 'Verse' },
        });
        applyPeerChange((doc) => {
            const marker = doc.markers?.markers.find((candidate) => candidate.id === 'm1');
            if (marker) {
                marker.name = 'Peer Verse';
            }
        });

        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: false });
        expect(markerStore.value?.markers[0]).toMatchObject({ id: 'm1', name: 'Peer Verse' });

        // Reset to the created marker so undo succeeds, then re-create the same id before redo.
        applyPeerChange((doc) => {
            const marker = doc.markers?.markers.find((candidate) => candidate.id === 'm1');
            if (marker) {
                marker.name = 'Verse';
            }
        });
        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
        expect(markerStore.value?.markers).toEqual([]);

        applyPeerChange((doc) => {
            doc.markers?.markers.push({
                id: 'm1',
                beat: 12,
                name: 'Peer Recreated',
                color: MARKER_COLOR_PRESETS[0],
            });
        });
        await redo();
        expect(markerStore.value?.markers).toEqual([
            { id: 'm1', beat: 12, name: 'Peer Recreated', color: MARKER_COLOR_PRESETS[0] },
        ]);
        expect(notifications.some((note) => note.level === 'warning')).toBe(true);
    });

    it('refuses addSection undo when a peer changed its bounds, and refuses redo when a peer re-created its id', async () => {
        await executeAppAction({
            type: 'addSection',
            payload: { sectionId: 's1', startBeat: 0, endBeat: 8, name: 'Intro' },
        });
        applyPeerChange((doc) => {
            const section = doc.markers?.sections.find((candidate) => candidate.id === 's1');
            if (section) {
                section.endBeat = 16;
            }
        });

        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: false });
        expect(markerStore.value?.sections[0]).toMatchObject({ id: 's1', endBeat: 16 });

        applyPeerChange((doc) => {
            const section = doc.markers?.sections.find((candidate) => candidate.id === 's1');
            if (section) {
                section.endBeat = 8;
            }
        });
        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: true });
        expect(markerStore.value?.sections).toEqual([]);

        applyPeerChange((doc) => {
            doc.markers?.sections.push({
                id: 's1',
                startBeat: 8,
                endBeat: 24,
                name: 'Peer Intro',
                color: SECTION_COLORS[0],
            });
        });
        await redo();
        expect(markerStore.value?.sections).toEqual([
            { id: 's1', startBeat: 8, endBeat: 24, name: 'Peer Intro', color: SECTION_COLORS[0] },
        ]);
    });

    it('refuses diverged undo and redo for renameMarker, setMarkerColor, renameSection, and setSectionColor', async () => {
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'm1', beat: 4, name: 'Verse', color: MARKER_COLOR_PRESETS[0] },
        });
        await executeAppAction({
            type: 'addSection',
            payload: { sectionId: 's1', startBeat: 0, endBeat: 8, name: 'Intro', color: SECTION_COLORS[0] },
        });

        await executeAppAction({ type: 'renameMarker', payload: { markerId: 'm1', name: 'Chorus' } });
        applyPeerChange((doc) => {
            const marker = doc.markers?.markers.find((candidate) => candidate.id === 'm1');
            if (marker) {
                marker.name = 'Peer Name';
            }
        });
        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: false });
        expect(markerStore.value?.markers[0]?.name).toBe('Peer Name');

        await executeAppAction({
            type: 'setMarkerColor',
            payload: { markerId: 'm1', color: MARKER_COLOR_PRESETS[1] },
        });
        await undo({ stepOverConflicts: false });
        applyPeerChange((doc) => {
            const marker = doc.markers?.markers.find((candidate) => candidate.id === 'm1');
            if (marker) {
                marker.color = MARKER_COLOR_PRESETS[2];
            }
        });
        await redo();
        expect(markerStore.value?.markers[0]?.color).toBe(MARKER_COLOR_PRESETS[2]);

        await executeAppAction({ type: 'renameSection', payload: { sectionId: 's1', name: 'Bridge' } });
        applyPeerChange((doc) => {
            const section = doc.markers?.sections.find((candidate) => candidate.id === 's1');
            if (section) {
                section.name = 'Peer Bridge';
            }
        });
        await expect(undo({ stepOverConflicts: false })).resolves.toEqual({ headConsumed: false });
        expect(markerStore.value?.sections[0]?.name).toBe('Peer Bridge');

        await executeAppAction({
            type: 'setSectionColor',
            payload: { sectionId: 's1', color: SECTION_COLORS[1] },
        });
        await undo({ stepOverConflicts: false });
        applyPeerChange((doc) => {
            const section = doc.markers?.sections.find((candidate) => candidate.id === 's1');
            if (section) {
                section.color = SECTION_COLORS[2];
            }
        });
        await redo();
        expect(markerStore.value?.sections[0]?.color).toBe(SECTION_COLORS[2]);
    });

    it('steps over a conflicted renameSection and undoes the older unconflicted renameMarker', async () => {
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'm1', beat: 4, name: 'Start' },
        });
        await executeAppAction({
            type: 'addSection',
            payload: { sectionId: 's1', startBeat: 0, endBeat: 8, name: 'Intro' },
        });
        await executeAppAction({ type: 'renameMarker', payload: { markerId: 'm1', name: 'Renamed' } });
        await executeAppAction({ type: 'renameSection', payload: { sectionId: 's1', name: 'Verse' } });

        applyPeerChange((doc) => {
            const section = doc.markers?.sections.find((candidate) => candidate.id === 's1');
            if (section) {
                section.name = 'Peer Verse';
            }
        });

        await undo();

        expect(markerStore.value?.sections[0]?.name).toBe('Peer Verse');
        expect(markerStore.value?.markers[0]?.name).toBe('Start');
    });

    it('commits, undoes, and redoes marker and section edits inside requireCompensation batches', async () => {
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'm1', beat: 4, name: 'Start', color: MARKER_COLOR_PRESETS[0] },
        });
        await executeAppAction({
            type: 'addSection',
            payload: { sectionId: 's1', startBeat: 0, endBeat: 8, name: 'Intro', color: SECTION_COLORS[0] },
        });

        const batchResult = await executeAppActionBatch(
            [
                { type: 'renameMarker', payload: { markerId: 'm1', name: 'Mid' } },
                { type: 'renameMarker', payload: { markerId: 'm1', name: 'End' } },
                { type: 'setMarkerColor', payload: { markerId: 'm1', color: MARKER_COLOR_PRESETS[1] } },
                { type: 'setMarkerColor', payload: { markerId: 'm1', color: MARKER_COLOR_PRESETS[2] } },
                { type: 'renameSection', payload: { sectionId: 's1', name: 'Verse' } },
                { type: 'renameSection', payload: { sectionId: 's1', name: 'Chorus' } },
                { type: 'setSectionColor', payload: { sectionId: 's1', color: SECTION_COLORS[1] } },
                { type: 'setSectionColor', payload: { sectionId: 's1', color: SECTION_COLORS[2] } },
            ],
            {
                groupId: 'batch-marker-fields',
                groupLabel: 'Update marker and section fields',
                requireCompensation: true,
            }
        );
        expect(batchResult.status).toBe('committed');
        expect(markerStore.value?.markers[0]).toMatchObject({ name: 'End', color: MARKER_COLOR_PRESETS[2] });
        expect(markerStore.value?.sections[0]).toMatchObject({ name: 'Chorus', color: SECTION_COLORS[2] });

        await undo({ stepOverConflicts: false });
        expect(markerStore.value?.markers[0]).toMatchObject({ name: 'Start', color: MARKER_COLOR_PRESETS[0] });
        expect(markerStore.value?.sections[0]).toMatchObject({ name: 'Intro', color: SECTION_COLORS[0] });

        await redo();
        expect(markerStore.value?.markers[0]).toMatchObject({ name: 'End', color: MARKER_COLOR_PRESETS[2] });
        expect(markerStore.value?.sections[0]).toMatchObject({ name: 'Chorus', color: SECTION_COLORS[2] });
    });

    it('commits and undoes resizeSection and reorderSection inside requireCompensation batches', async () => {
        await executeAppAction({
            type: 'addSection',
            payload: { sectionId: 's1', startBeat: 0, endBeat: 8, name: 'Intro' },
        });
        await executeAppAction({
            type: 'addSection',
            payload: { sectionId: 's2', startBeat: 8, endBeat: 16, name: 'Verse' },
        });

        const batchResult = await executeAppActionBatch(
            [
                { type: 'reorderSection', payload: { sectionId: 's1', direction: 'right' } },
                { type: 'resizeSection', payload: { sectionId: 's1', startBeat: 8, endBeat: 20 } },
            ],
            { groupId: 'batch-reorder-resize-comp', groupLabel: 'Reorder and resize', requireCompensation: true }
        );
        expect(batchResult.status).toBe('committed');
        expect(markerStore.value?.sections.map((section) => section.id)).toEqual(['s2', 's1']);
        expect(markerStore.value?.sections[1]).toMatchObject({ startBeat: 8, endBeat: 20 });

        await undo({ stepOverConflicts: false });
        expect(markerStore.value?.sections.map((section) => section.id)).toEqual(['s1', 's2']);
        expect(markerStore.value?.sections[0]).toMatchObject({ startBeat: 0, endBeat: 8 });

        await redo();
        expect(markerStore.value?.sections.map((section) => section.id)).toEqual(['s2', 's1']);
        expect(markerStore.value?.sections[1]).toMatchObject({ startBeat: 8, endBeat: 20 });
    });

    it.each([undefined, ''])(
        'refuses executeAppAction for addMarker and addSection when expectedAbsent has id %j without minting or writing',
        async (id) => {
            const markerAction = {
                type: 'addMarker' as const,
                payload: { beat: 4, name: 'Ghost', markerId: id, expectedAbsent: true as const },
            };
            await expect(executeAppAction(markerAction)).rejects.toThrow(/conflicts with current project state/);
            expect(markerAction.payload.markerId).toBe(id);
            expect(markerStore.value?.markers).toEqual([]);
            expect(rootDocument().markers).toBeUndefined();

            const sectionAction = {
                type: 'addSection' as const,
                payload: { startBeat: 0, endBeat: 8, name: 'Ghost', sectionId: id, expectedAbsent: true as const },
            };
            await expect(executeAppAction(sectionAction)).rejects.toThrow(/conflicts with current project state/);
            expect(sectionAction.payload.sectionId).toBe(id);
            expect(markerStore.value?.sections).toEqual([]);
            expect(rootDocument().markers).toBeUndefined();
        }
    );
});
