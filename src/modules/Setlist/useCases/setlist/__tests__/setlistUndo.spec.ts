import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { setlistProjectRevisionStore } from '../../../stores/setlistProjectRevisionStore';
import { defaultSetlistState, setlistStore, type SetlistItem, type SetlistState } from '../../../stores/setlistStore';
import { getSetlistHandlers } from '../../getSetlistHandlers';
import { addSetlistItem } from '../addSetlistItem';
import { goToItem } from '../goToItem';
import { nextItem } from '../nextItem';
import { previousItem } from '../previousItem';
import { removeSetlistItem } from '../removeSetlistItem';
import { renameSetlist } from '../renameSetlist';
import { reorderSetlistItems } from '../reorderSetlistItems';
import { setCountIn } from '../setCountIn';
import { toggleAutoAdvance } from '../toggleAutoAdvance';
import { updateSetlistItem } from '../updateSetlistItem';

vi.mock('../../../repositories/setlistItemIdCounter', async (importOriginal) => {
    const mod = await importOriginal<typeof import('../../../repositories/setlistItemIdCounter')>();
    return {
        ...mod,
        getNextSetlistItemId: () => 'setlist-new',
    };
});

function baseItem(id: string): SetlistItem {
    return {
        id,
        name: id,
        projectPath: null,
        bpm: null,
        timeSignature: null,
        estimatedDuration: 10,
        notes: '',
        programChange: null,
        color: '#000',
        autoStop: true,
        gapSeconds: 0,
        markers: [],
    };
}

function seed(overrides: Partial<SetlistState> = {}): void {
    setlistStore.set({
        ...defaultSetlistState,
        name: 'Set',
        items: [],
        ...overrides,
    });
    flushAutomergeStorageWrites();
}

describe('setlist command undo/redo and CRDT persistence', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('setlist undo spec');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        clearUndoHistory();
        registerHandlerMap(getSetlistHandlers());
        injectDependencies(goToItem, {
            eventBus: { emit: vi.fn().mockResolvedValue(undefined) },
        });
        setlistProjectRevisionStore.set(0);
        seed();
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        Container.clear();
    });

    it('addSetlistItem commits through CRDT, records labeled undo history, and undoes/redoes cleanly', async () => {
        addSetlistItem('Opener', 60);

        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        expect(undoHistoryStore.value?.past[0]?.label).toBe('Add setlist item: Opener');
        expect(setlistStore.value?.items.map((item) => item.name)).toEqual(['Opener']);
        expect(getCrdtDoc<{ setlist?: { items: SetlistItem[] } }>('root')?.setlist?.items.map((i) => i.name)).toEqual([
            'Opener',
        ]);

        await undo();
        expect(setlistStore.value?.items).toEqual([]);
        expect(getCrdtDoc<{ setlist?: { items: SetlistItem[] } }>('root')?.setlist?.items).toEqual([]);

        await redo();
        expect(setlistStore.value?.items.map((item) => item.name)).toEqual(['Opener']);
    });

    it('removeSetlistItem only records history when the id exists and restores on undo', async () => {
        removeSetlistItem('missing');
        await Promise.resolve();
        expect(undoHistoryStore.value?.past).toEqual([]);

        seed({ items: [baseItem('x')] });
        removeSetlistItem('x');

        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        expect(undoHistoryStore.value?.past[0]?.label).toBe('Remove setlist item: x');
        expect(setlistStore.value?.items).toEqual([]);

        await undo();
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['x']);

        await redo();
        expect(setlistStore.value?.items).toEqual([]);
    });

    it('reorderSetlistItems records history and restores original order on undo', async () => {
        seed({ items: [baseItem('a'), baseItem('b')] });
        reorderSetlistItems(0, 1);

        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        expect(undoHistoryStore.value?.past[0]?.label).toBe('Reorder setlist');
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['b', 'a']);

        await undo();
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['a', 'b']);

        await redo();
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['b', 'a']);
    });

    it('renameSetlist skips unchanged names and records undo for real changes', async () => {
        renameSetlist('Set');
        await Promise.resolve();
        expect(undoHistoryStore.value?.past).toEqual([]);

        renameSetlist('Fresh');
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        expect(undoHistoryStore.value?.past[0]?.label).toBe('Rename setlist: Fresh');
        expect(setlistStore.value?.name).toBe('Fresh');

        await undo();
        expect(setlistStore.value?.name).toBe('Set');
    });

    it('updateSetlistItem records undo with the item name and reverts on undo', async () => {
        seed({ items: [baseItem('x')] });
        updateSetlistItem('x', { name: 'Renamed', estimatedDuration: 240 });

        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        expect(undoHistoryStore.value?.past[0]?.label).toBe('Update setlist item: x');
        expect(setlistStore.value?.items[0]).toMatchObject({ name: 'Renamed', estimatedDuration: 240 });

        await undo();
        expect(setlistStore.value?.items[0]).toMatchObject({ name: 'x', estimatedDuration: 10 });
    });

    it('setCountIn records undo only when the value changes', async () => {
        setCountIn(1);
        await Promise.resolve();
        expect(undoHistoryStore.value?.past).toEqual([]);

        setCountIn(4);
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        expect(undoHistoryStore.value?.past[0]?.label).toBe('Set count-in bars');
        expect(setlistStore.value?.countInBars).toBe(4);

        await undo();
        expect(setlistStore.value?.countInBars).toBe(1);
    });

    it('toggleAutoAdvance uses the target direction in the label and toggles on undo', async () => {
        toggleAutoAdvance();
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        expect(undoHistoryStore.value?.past[0]?.label).toBe('Enable auto-advance');
        expect(setlistStore.value?.autoAdvance).toBe(true);

        toggleAutoAdvance();
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(2));
        expect(undoHistoryStore.value?.past[1]?.label).toBe('Disable auto-advance');
        expect(setlistStore.value?.autoAdvance).toBe(false);

        await undo();
        expect(setlistStore.value?.autoAdvance).toBe(true);
    });

    it('cursor stepping via goToItem, nextItem, and previousItem stays local runtime state without staging CRDT writes or undo entries', async () => {
        seed({
            items: [baseItem('a'), baseItem('b'), baseItem('c')],
            currentIndex: 0,
        });
        const baselineRevision = captureProjectRevision();
        const baselineDirtyRevision = setlistProjectRevisionStore.value;

        await goToItem(2);
        expect(setlistStore.value?.currentIndex).toBe(2);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        flushAutomergeStorageWrites();
        expect(captureProjectRevision()).toBe(baselineRevision);
        expect(setlistProjectRevisionStore.value).toBe(baselineDirtyRevision);
        expect(undoHistoryStore.value?.past).toEqual([]);

        await goToItem(2);
        expect(setlistStore.value?.currentIndex).toBe(2);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        flushAutomergeStorageWrites();
        expect(captureProjectRevision()).toBe(baselineRevision);
        expect(setlistProjectRevisionStore.value).toBe(baselineDirtyRevision);
        expect(undoHistoryStore.value?.past).toEqual([]);

        await previousItem();
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        flushAutomergeStorageWrites();
        expect(captureProjectRevision()).toBe(baselineRevision);
        expect(setlistProjectRevisionStore.value).toBe(baselineDirtyRevision);
        expect(undoHistoryStore.value?.past).toEqual([]);

        await nextItem();
        expect(setlistStore.value?.currentIndex).toBe(2);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        flushAutomergeStorageWrites();
        expect(captureProjectRevision()).toBe(baselineRevision);
        expect(setlistProjectRevisionStore.value).toBe(baselineDirtyRevision);
        expect(undoHistoryStore.value?.past).toEqual([]);
    });

    it('preserves the stepped cursor across undo and redo after durable addSetlistItem and reorderSetlistItems edits', async () => {
        seed({
            items: [baseItem('a'), baseItem('b')],
            currentIndex: 0,
        });

        addSetlistItem('c', 120);
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));

        await goToItem(1);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('b');

        expect((await undo()).headConsumed).toBe(true);
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['a', 'b']);
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('b');

        await redo();
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['a', 'b', 'setlist-new']);
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('b');

        reorderSetlistItems(0, 2);
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(2));
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['b', 'setlist-new', 'a']);
        expect(setlistStore.value?.currentIndex).toBe(0);

        await goToItem(1);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('setlist-new');

        expect((await undo()).headConsumed).toBe(true);
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['a', 'b', 'setlist-new']);
        expect(setlistStore.value?.currentIndex).toBe(2);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('setlist-new');

        await redo();
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['b', 'setlist-new', 'a']);
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('setlist-new');
    });

    it('keeps the active song after removeSetlistItem when stepping away and back before undo and redo', async () => {
        seed({
            items: [baseItem('a'), baseItem('b'), baseItem('c')],
            currentIndex: 1,
        });

        removeSetlistItem('b');
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));

        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['a', 'c']);
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('c');

        await previousItem();
        expect(setlistStore.value?.currentIndex).toBe(0);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('a');

        await nextItem();
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('c');

        expect((await undo()).headConsumed).toBe(true);
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['a', 'b', 'c']);
        expect(getCrdtDoc<{ setlist?: { items: SetlistItem[] } }>('root')?.setlist?.items.map((i) => i.id)).toEqual([
            'a',
            'b',
            'c',
        ]);
        expect(setlistStore.value?.currentIndex).toBe(2);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('c');

        await redo();
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['a', 'c']);
        expect(setlistStore.value?.currentIndex).toBe(1);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('c');
    });

    it('keeps the active song when undoing removeSetlistItem without stepping away', async () => {
        seed({
            items: [baseItem('a'), baseItem('b'), baseItem('c')],
            currentIndex: 1,
        });

        removeSetlistItem('b');
        await vi.waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));

        expect((await undo()).headConsumed).toBe(true);
        expect(setlistStore.value?.items.map((item) => item.id)).toEqual(['a', 'b', 'c']);
        expect(getCrdtDoc<{ setlist?: { items: SetlistItem[] } }>('root')?.setlist?.items.map((i) => i.id)).toEqual([
            'a',
            'b',
            'c',
        ]);
        expect(setlistStore.value?.currentIndex).toBe(2);
        expect(setlistStore.value?.items[setlistStore.value.currentIndex]?.id).toBe('c');
    });
});
