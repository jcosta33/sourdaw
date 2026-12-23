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

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type RootDocument = {
    markers: {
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

function markerInBoth(id: string) {
    return {
        store: markerStore.value?.markers.find((m) => m.id === id),
        crdt: rootDocument().markers.markers.find((m) => m.id === id),
    };
}

function sectionInBoth(id: string) {
    return {
        store: markerStore.value?.sections.find((s) => s.id === id),
        crdt: rootDocument().markers.sections.find((s) => s.id === id),
    };
}

describe('marker and section undo/redo conflict guards (#9064)', () => {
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
        resetCrdtProjectAuthority('marker and section undo conflict integration');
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

    describe('moveMarker', () => {
        it('refuses undo with conflict and warns when a collaborator moved the marker', async () => {
            await executeAppAction({
                type: 'addMarker',
                payload: { markerId: 'm1', beat: 4, name: 'Verse' },
            });
            await executeAppAction({
                type: 'moveMarker',
                payload: { markerId: 'm1', beat: 8 },
            });

            applyPeerChange((doc) => {
                const marker = doc.markers.markers.find((m) => m.id === 'm1');
                if (marker) {
                    marker.beat = 12;
                }
            });

            const result = await undo({ stepOverConflicts: false });

            expect(result).toEqual({ headConsumed: false });
            expect(markerInBoth('m1').store?.beat).toBe(12);
            expect(markerInBoth('m1').crdt?.beat).toBe(12);
            expect(notifications).toContainEqual(
                expect.objectContaining({
                    level: 'warning',
                    message: expect.stringContaining('project state has changed'),
                })
            );
        });

        it('refuses undo with conflict when a collaborator deleted the marker', async () => {
            await executeAppAction({
                type: 'addMarker',
                payload: { markerId: 'm1', beat: 4, name: 'Verse' },
            });
            await executeAppAction({
                type: 'moveMarker',
                payload: { markerId: 'm1', beat: 8 },
            });

            applyPeerChange((doc) => {
                const index = doc.markers.markers.findIndex((m) => m.id === 'm1');
                if (index >= 0) {
                    doc.markers.markers.splice(index, 1);
                }
            });

            const result = await undo({ stepOverConflicts: false });

            expect(result).toEqual({ headConsumed: false });
            expect(markerInBoth('m1').store).toBeUndefined();
            expect(markerInBoth('m1').crdt).toBeUndefined();
        });

        it('refuses redo with conflict when a collaborator moved the marker after undo', async () => {
            await executeAppAction({
                type: 'addMarker',
                payload: { markerId: 'm1', beat: 4, name: 'Verse' },
            });
            await executeAppAction({
                type: 'moveMarker',
                payload: { markerId: 'm1', beat: 8 },
            });
            await undo();
            expect(markerInBoth('m1').store?.beat).toBe(4);

            applyPeerChange((doc) => {
                const marker = doc.markers.markers.find((m) => m.id === 'm1');
                if (marker) {
                    marker.beat = 16;
                }
            });

            await redo();

            expect(markerInBoth('m1').store?.beat).toBe(16);
            expect(markerInBoth('m1').crdt?.beat).toBe(16);
            expect(notifications).toContainEqual(
                expect.objectContaining({
                    level: 'warning',
                    message: expect.stringContaining('project state has changed'),
                })
            );
        });
    });

    describe('moveSection', () => {
        it('refuses undo with conflict when a collaborator moved the section', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 4, endBeat: 12, name: 'Verse' },
            });
            await executeAppAction({
                type: 'moveSection',
                payload: { sectionId: 's1', startBeat: 8 },
            });

            applyPeerChange((doc) => {
                const section = doc.markers.sections.find((s) => s.id === 's1');
                if (section) {
                    section.startBeat = 12;
                    section.endBeat = 20;
                }
            });

            const result = await undo({ stepOverConflicts: false });

            expect(result).toEqual({ headConsumed: false });
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 12, endBeat: 20 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 12, endBeat: 20 });
        });

        it('refuses undo with conflict when a collaborator deleted the section', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 4, endBeat: 12, name: 'Verse' },
            });
            await executeAppAction({
                type: 'moveSection',
                payload: { sectionId: 's1', startBeat: 8 },
            });

            applyPeerChange((doc) => {
                const index = doc.markers.sections.findIndex((s) => s.id === 's1');
                if (index >= 0) {
                    doc.markers.sections.splice(index, 1);
                }
            });

            const result = await undo({ stepOverConflicts: false });

            expect(result).toEqual({ headConsumed: false });
            expect(sectionInBoth('s1').store).toBeUndefined();
            expect(sectionInBoth('s1').crdt).toBeUndefined();
        });

        it('preserves a collaborator resize when undoing a section move whose startBeat still matches', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 4, endBeat: 12, name: 'Verse' },
            });
            await executeAppAction({
                type: 'moveSection',
                payload: { sectionId: 's1', startBeat: 8 },
            });

            applyPeerChange((doc) => {
                const section = doc.markers.sections.find((s) => s.id === 's1');
                if (section) {
                    section.endBeat = 24;
                }
            });

            const result = await undo({ stepOverConflicts: false });

            expect(result).toEqual({ headConsumed: true });
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 4, endBeat: 20 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 4, endBeat: 20 });
        });
    });

    describe('resizeSection', () => {
        it('refuses undo with conflict when a collaborator resized the section', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 0, endBeat: 16, name: 'Verse' },
            });
            await executeAppAction({
                type: 'resizeSection',
                payload: { sectionId: 's1', startBeat: 4, endBeat: 12 },
            });

            applyPeerChange((doc) => {
                const section = doc.markers.sections.find((s) => s.id === 's1');
                if (section) {
                    section.endBeat = 20;
                }
            });

            const result = await undo({ stepOverConflicts: false });

            expect(result).toEqual({ headConsumed: false });
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 4, endBeat: 20 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 4, endBeat: 20 });
        });

        it('refuses undo with conflict when a collaborator moved the section', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 0, endBeat: 16, name: 'Verse' },
            });
            await executeAppAction({
                type: 'resizeSection',
                payload: { sectionId: 's1', startBeat: 4, endBeat: 12 },
            });

            applyPeerChange((doc) => {
                const section = doc.markers.sections.find((s) => s.id === 's1');
                if (section) {
                    section.startBeat = 8;
                    section.endBeat = 16;
                }
            });

            const result = await undo({ stepOverConflicts: false });

            expect(result).toEqual({ headConsumed: false });
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 8, endBeat: 16 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 8, endBeat: 16 });
        });

        it('refuses undo with conflict when a collaborator deleted the section', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 0, endBeat: 16, name: 'Verse' },
            });
            await executeAppAction({
                type: 'resizeSection',
                payload: { sectionId: 's1', startBeat: 4, endBeat: 12 },
            });

            applyPeerChange((doc) => {
                const index = doc.markers.sections.findIndex((s) => s.id === 's1');
                if (index >= 0) {
                    doc.markers.sections.splice(index, 1);
                }
            });

            const result = await undo({ stepOverConflicts: false });

            expect(result).toEqual({ headConsumed: false });
            expect(sectionInBoth('s1').store).toBeUndefined();
            expect(sectionInBoth('s1').crdt).toBeUndefined();
        });

        it('refuses redo with conflict when a collaborator resized the section after undo', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 0, endBeat: 16, name: 'Verse' },
            });
            await executeAppAction({
                type: 'resizeSection',
                payload: { sectionId: 's1', startBeat: 4, endBeat: 12 },
            });
            await undo();
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 0, endBeat: 16 });

            applyPeerChange((doc) => {
                const section = doc.markers.sections.find((s) => s.id === 's1');
                if (section) {
                    section.endBeat = 24;
                }
            });

            await redo();

            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 0, endBeat: 24 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 0, endBeat: 24 });
        });
    });

    describe('reorderSection', () => {
        async function setupTwoSectionsWithGap() {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 0, endBeat: 16, name: 'Intro' },
            });
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's2', startBeat: 24, endBeat: 40, name: 'Verse' },
            });
            await executeAppAction({
                type: 'reorderSection',
                payload: { sectionId: 's1', direction: 'right' },
            });
        }

        it('refuses undo without partial restore when a collaborator edited the neighbor section', async () => {
            await setupTwoSectionsWithGap();
            const beforeConflict = structuredClone(markerStore.value?.sections);

            applyPeerChange((doc) => {
                const neighbor = doc.markers.sections.find((s) => s.id === 's2');
                if (neighbor) {
                    neighbor.endBeat = 28;
                }
            });
            const expectedAfterConflict = structuredClone(markerStore.value?.sections);
            expect(expectedAfterConflict).not.toEqual(beforeConflict);

            const result = await undo({ stepOverConflicts: false });

            expect(result).toEqual({ headConsumed: false });
            expect(markerStore.value?.sections).toEqual(expectedAfterConflict);
            expect(rootDocument().markers.sections).toEqual(expectedAfterConflict);
        });

        it('refuses undo without partial restore when a collaborator deleted the moved section', async () => {
            await setupTwoSectionsWithGap();

            applyPeerChange((doc) => {
                const index = doc.markers.sections.findIndex((s) => s.id === 's1');
                if (index >= 0) {
                    doc.markers.sections.splice(index, 1);
                }
            });
            const expectedAfterConflict = structuredClone(markerStore.value?.sections);

            const result = await undo({ stepOverConflicts: false });

            expect(result).toEqual({ headConsumed: false });
            expect(markerStore.value?.sections).toEqual(expectedAfterConflict);
            expect(rootDocument().markers.sections).toEqual(expectedAfterConflict);
        });
    });

    describe('clamped edits undo and redo cleanly when unconflicted', () => {
        it('undoes and redoes a negative moveMarker clamped to 0', async () => {
            await executeAppAction({
                type: 'addMarker',
                payload: { markerId: 'm1', beat: 6, name: 'Intro' },
            });
            await executeAppAction({
                type: 'moveMarker',
                payload: { markerId: 'm1', beat: -5 },
            });
            expect(markerInBoth('m1').store?.beat).toBe(0);
            expect(markerInBoth('m1').crdt?.beat).toBe(0);

            const undoResult = await undo({ stepOverConflicts: false });
            expect(undoResult).toEqual({ headConsumed: true });
            expect(markerInBoth('m1').store?.beat).toBe(6);
            expect(markerInBoth('m1').crdt?.beat).toBe(6);

            await redo();
            expect(markerInBoth('m1').store?.beat).toBe(0);
            expect(markerInBoth('m1').crdt?.beat).toBe(0);
        });

        it('undoes and redoes a negative moveSection clamped to 0', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 4, endBeat: 12, name: 'Intro' },
            });
            await executeAppAction({
                type: 'moveSection',
                payload: { sectionId: 's1', startBeat: -4 },
            });
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 0, endBeat: 8 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 0, endBeat: 8 });

            const undoResult = await undo({ stepOverConflicts: false });
            expect(undoResult).toEqual({ headConsumed: true });
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 4, endBeat: 12 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 4, endBeat: 12 });

            await redo();
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 0, endBeat: 8 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 0, endBeat: 8 });
        });

        it('undoes and redoes a resizeSection clamped to minimum duration 4', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 2, endBeat: 14, name: 'Verse' },
            });
            await executeAppAction({
                type: 'resizeSection',
                payload: { sectionId: 's1', startBeat: 4, endBeat: 5 },
            });
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 4, endBeat: 8 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 4, endBeat: 8 });

            const undoResult = await undo({ stepOverConflicts: false });
            expect(undoResult).toEqual({ headConsumed: true });
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 2, endBeat: 14 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 2, endBeat: 14 });

            await redo();
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 4, endBeat: 8 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 4, endBeat: 8 });
        });
    });

    describe('grouped batch undo/redo', () => {
        it('undoes and redoes batched moveMarker actions against both CRDT authority and store', async () => {
            await executeAppAction({
                type: 'addMarker',
                payload: { markerId: 'm1', beat: 4, name: 'Drop' },
            });

            const batchResult = await executeAppActionBatch(
                [
                    { type: 'moveMarker', payload: { markerId: 'm1', beat: 8 } },
                    { type: 'moveMarker', payload: { markerId: 'm1', beat: 12 } },
                ],
                { groupId: 'batch-move-marker', groupLabel: 'Move marker twice' }
            );
            expect(batchResult.status).toBe('committed');
            expect(markerInBoth('m1').store?.beat).toBe(12);
            expect(markerInBoth('m1').crdt?.beat).toBe(12);

            await undo();
            expect(markerInBoth('m1').store?.beat).toBe(4);
            expect(markerInBoth('m1').crdt?.beat).toBe(4);

            await redo();
            expect(markerInBoth('m1').store?.beat).toBe(12);
            expect(markerInBoth('m1').crdt?.beat).toBe(12);
        });

        it('undoes and redoes batched moveSection and resizeSection actions on the same section', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 0, endBeat: 8, name: 'Verse' },
            });

            const batchResult = await executeAppActionBatch(
                [
                    { type: 'moveSection', payload: { sectionId: 's1', startBeat: 4 } },
                    { type: 'resizeSection', payload: { sectionId: 's1', startBeat: 4, endBeat: 20 } },
                ],
                { groupId: 'batch-move-resize', groupLabel: 'Move and resize section' }
            );
            expect(batchResult).toEqual({ status: 'committed', actions: expect.anything() });
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 4, endBeat: 20 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 4, endBeat: 20 });

            await undo();
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 0, endBeat: 8 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 0, endBeat: 8 });

            await redo();
            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 4, endBeat: 20 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 4, endBeat: 20 });
        });

        it('undoes and redoes batched reorderSection and resizeSection actions against both CRDT authority and store', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 0, endBeat: 16, name: 'Intro' },
            });
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's2', startBeat: 24, endBeat: 40, name: 'Verse' },
            });
            const initialSections = structuredClone(markerStore.value?.sections);

            const batchResult = await executeAppActionBatch(
                [
                    { type: 'reorderSection', payload: { sectionId: 's1', direction: 'right' } },
                    { type: 'resizeSection', payload: { sectionId: 's1', startBeat: 16, endBeat: 40 } },
                ],
                { groupId: 'batch-reorder-resize', groupLabel: 'Reorder and resize section' }
            );
            expect(batchResult).toEqual({ status: 'committed', actions: expect.anything() });
            const expectedAfter = [
                { id: 's2', startBeat: 0, endBeat: 16, name: 'Verse' },
                { id: 's1', startBeat: 16, endBeat: 40, name: 'Intro' },
            ];
            expect(
                markerStore.value?.sections.map(({ id, startBeat, endBeat, name }) => ({
                    id,
                    startBeat,
                    endBeat,
                    name,
                }))
            ).toEqual(expectedAfter);
            expect(
                rootDocument().markers.sections.map(({ id, startBeat, endBeat, name }) => ({
                    id,
                    startBeat,
                    endBeat,
                    name,
                }))
            ).toEqual(expectedAfter);

            await undo();
            expect(markerStore.value?.sections).toEqual(initialSections);
            expect(rootDocument().markers.sections).toEqual(initialSections);

            await redo();
            expect(
                markerStore.value?.sections.map(({ id, startBeat, endBeat, name }) => ({
                    id,
                    startBeat,
                    endBeat,
                    name,
                }))
            ).toEqual(expectedAfter);
            expect(
                rootDocument().markers.sections.map(({ id, startBeat, endBeat, name }) => ({
                    id,
                    startBeat,
                    endBeat,
                    name,
                }))
            ).toEqual(expectedAfter);
        });
    });

    describe('undo step-over (canReportConflict: true)', () => {
        it('steps over a conflicted moveMarker and undoes the older conflict-guarded edit', async () => {
            await executeAppAction({
                type: 'addMarker',
                payload: { markerId: 'm1', beat: 4, name: 'Verse' },
            });
            await executeAppAction({
                type: 'addMarker',
                payload: { markerId: 'm-other', beat: 16, name: 'Other' },
            });
            await executeAppAction({
                type: 'moveMarker',
                payload: { markerId: 'm-other', beat: 20 },
            });
            await executeAppAction({
                type: 'moveMarker',
                payload: { markerId: 'm1', beat: 8 },
            });

            applyPeerChange((doc) => {
                const marker = doc.markers.markers.find((m) => m.id === 'm1');
                if (marker) {
                    marker.beat = 12;
                }
            });

            await undo();

            expect(markerInBoth('m1').store?.beat).toBe(12);
            expect(markerInBoth('m1').crdt?.beat).toBe(12);
            expect(markerInBoth('m-other').store?.beat).toBe(16);
            expect(markerInBoth('m-other').crdt?.beat).toBe(16);
        });

        it('steps over a conflicted moveSection and undoes the older conflict-guarded edit', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 0, endBeat: 8, name: 'Verse' },
            });
            await executeAppAction({
                type: 'addMarker',
                payload: { markerId: 'm-other', beat: 16, name: 'Other' },
            });
            await executeAppAction({
                type: 'moveMarker',
                payload: { markerId: 'm-other', beat: 20 },
            });
            await executeAppAction({
                type: 'moveSection',
                payload: { sectionId: 's1', startBeat: 4 },
            });

            applyPeerChange((doc) => {
                const section = doc.markers.sections.find((s) => s.id === 's1');
                if (section) {
                    section.startBeat = 10;
                    section.endBeat = 18;
                }
            });

            await undo();

            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 10, endBeat: 18 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 10, endBeat: 18 });
            expect(markerInBoth('m-other').store?.beat).toBe(16);
            expect(markerInBoth('m-other').crdt?.beat).toBe(16);
        });

        it('steps over a conflicted resizeSection and undoes the older conflict-guarded edit', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 0, endBeat: 16, name: 'Verse' },
            });
            await executeAppAction({
                type: 'addMarker',
                payload: { markerId: 'm-other', beat: 32, name: 'Other' },
            });
            await executeAppAction({
                type: 'moveMarker',
                payload: { markerId: 'm-other', beat: 36 },
            });
            await executeAppAction({
                type: 'resizeSection',
                payload: { sectionId: 's1', startBeat: 4, endBeat: 12 },
            });

            applyPeerChange((doc) => {
                const section = doc.markers.sections.find((s) => s.id === 's1');
                if (section) {
                    section.endBeat = 24;
                }
            });

            await undo();

            expect(sectionInBoth('s1').store).toMatchObject({ startBeat: 4, endBeat: 24 });
            expect(sectionInBoth('s1').crdt).toMatchObject({ startBeat: 4, endBeat: 24 });
            expect(markerInBoth('m-other').store?.beat).toBe(32);
            expect(markerInBoth('m-other').crdt?.beat).toBe(32);
        });

        it('steps over a conflicted reorderSection and undoes the older conflict-guarded edit', async () => {
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's1', startBeat: 0, endBeat: 16, name: 'Intro' },
            });
            await executeAppAction({
                type: 'addSection',
                payload: { sectionId: 's2', startBeat: 24, endBeat: 40, name: 'Verse' },
            });
            await executeAppAction({
                type: 'addMarker',
                payload: { markerId: 'm-other', beat: 48, name: 'Other' },
            });
            await executeAppAction({
                type: 'moveMarker',
                payload: { markerId: 'm-other', beat: 52 },
            });
            await executeAppAction({
                type: 'reorderSection',
                payload: { sectionId: 's1', direction: 'right' },
            });

            applyPeerChange((doc) => {
                const neighbor = doc.markers.sections.find((s) => s.id === 's2');
                if (neighbor) {
                    neighbor.endBeat = 30;
                }
            });
            const expectedSections = structuredClone(markerStore.value?.sections);

            await undo();

            expect(markerStore.value?.sections).toEqual(expectedSections);
            expect(rootDocument().markers.sections).toEqual(expectedSections);
            expect(markerInBoth('m-other').store?.beat).toBe(48);
            expect(markerInBoth('m-other').crdt?.beat).toBe(48);
        });
    });
});
