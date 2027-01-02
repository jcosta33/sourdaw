import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultTrackState,
    mixerSnapshotProjectRevisionStore,
    takeLaneStore,
    trackStore,
} from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    getMixerSnapshots,
    hydrateMixerSnapshots,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { loopStationProjectRevisionStore } from '#/modules/SessionLauncher/stores';
import { defaultSetlistState, setlistProjectRevisionStore, setlistStore } from '#/modules/Setlist/stores';
import { getSetlistHandlers } from '#/modules/Setlist/useCases';
import { tempoProjectRevisionStore } from '#/modules/Transport/stores';

import { defaultProjectStoreState, projectStore } from '../../../../stores/projectStore';
import { setProjectKeyRoot } from '../../../setProjectKeyRoot';
import { setProjectScaleName } from '../../../setProjectScaleName';
import { initProjectDirtyTracking } from '../initProjectDirtyTracking';

describe('project dirty tracking subscriptions', () => {
    let dispose: (() => void) | undefined;

    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('project dirty subscriptions');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        trackStore.set(structuredClone(defaultTrackState));
        takeLaneStore.set({ lanes: [] });
        flushAutomergeStorageWrites();
        dispose = initProjectDirtyTracking(
            loopStationProjectRevisionStore.subscribe,
            setlistProjectRevisionStore.subscribe
        );
        expect(projectStore.value?.dirty).toBe(false);
    });

    afterEach(() => {
        dispose?.();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    function publishTempoCommit(): void {
        tempoProjectRevisionStore.set((tempoProjectRevisionStore.value ?? 0) + 1);
    }

    function publishLoopCommit(): void {
        loopStationProjectRevisionStore.set((loopStationProjectRevisionStore.value ?? 0) + 1);
    }

    function publishSetlistCommit(): void {
        setlistProjectRevisionStore.set((setlistProjectRevisionStore.value ?? 0) + 1);
    }

    function publishMixerSnapshotCommit(): void {
        mixerSnapshotProjectRevisionStore.set((mixerSnapshotProjectRevisionStore.value ?? 0) + 1);
    }

    function publishSelectedTake(): void {
        takeLaneStore.set({
            lanes: [
                {
                    id: 'recorded-lane',
                    trackId: 'recorded-track',
                    takes: [{ id: 'take-1', clipId: 'clip', name: 'Take 1', startBeat: 0, endBeat: 4, selected: true }],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'take-1' }],
                },
            ],
        });
    }

    it('marks dirty when only a persisted take lane changes', () => {
        publishSelectedTake();

        expect(projectStore.value?.dirty).toBe(true);
    });

    it('marks dirty synchronously when a tempo commit notification arrives', () => {
        publishTempoCommit();
        expect(projectStore.value?.dirty).toBe(true);
    });

    it('marks dirty for a committed Loop Station or Setlist revision', () => {
        expect(projectStore.value?.dirty).toBe(false);
        publishLoopCommit();
        expect(projectStore.value?.dirty).toBe(true);

        projectStore.set({ ...projectStore.value!, dirty: false });
        publishSetlistCommit();
        expect(projectStore.value?.dirty).toBe(true);
    });

    it('marks dirty only for committed setlist changes via executeAppAction, not for aborted/no-op/conflict paths', async () => {
        fillActionDispatchRegisteredPorts();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getSetlistHandlers());
        clearUndoHistory();
        setlistStore.set({ ...defaultSetlistState, items: [] });
        flushAutomergeStorageWrites();
        projectStore.set({ ...projectStore.value!, dirty: false });

        try {
            const renameAction = {
                type: 'setSetlist',
                payload: {
                    label: 'Rename setlist: Tour',
                    expected: { name: 'Untitled Setlist', items: [], autoAdvance: false, countInBars: 1 },
                    replacement: { name: 'Tour', items: [], autoAdvance: false, countInBars: 1 },
                },
            } as const;

            await executeAppAction(renameAction, { shouldCommit: () => false });
            expect(projectStore.value?.dirty).toBe(false);
            expect(setlistStore.value?.name).toBe('Untitled Setlist');

            await executeAppAction(renameAction);
            expect(projectStore.value?.dirty).toBe(true);
            expect(setlistStore.value?.name).toBe('Tour');

            projectStore.set({ ...projectStore.value!, dirty: false });
            await executeAppAction({
                type: 'setSetlist',
                payload: {
                    label: 'Noop',
                    expected: { name: 'Tour', items: [], autoAdvance: false, countInBars: 1 },
                    replacement: { name: 'Tour', items: [], autoAdvance: false, countInBars: 1 },
                },
            });
            expect(projectStore.value?.dirty).toBe(false);
        } finally {
            clearHandlerRegistry();
            clearUndoHistory();
        }
    });

    it('marks dirty only for committed mixer snapshot changes, without creating undo history', async () => {
        fillActionDispatchRegisteredPorts();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();

        function markClean() {
            projectStore.set({ ...projectStore.value!, dirty: false });
        }

        try {
            const save = { type: 'editMixerSnapshot', payload: { kind: 'save' } } as const;
            await executeAppAction(save, { shouldCommit: () => false });
            expect(projectStore.value?.dirty).toBe(false);
            expect(getMixerSnapshots()).toEqual([]);

            await executeAppAction(save);
            const [snapshot] = getMixerSnapshots();
            expect(snapshot?.name).toBe('Snapshot 1');
            expect(projectStore.value?.dirty).toBe(true);

            markClean();
            const rename = {
                type: 'editMixerSnapshot',
                payload: { kind: 'rename', snapshotId: snapshot!.id, name: '  Chorus  ' },
            } as const;
            await executeAppAction(rename);
            expect(getMixerSnapshots()).toEqual([{ ...snapshot, name: 'Chorus' }]);
            expect(projectStore.value?.dirty).toBe(true);

            markClean();
            await executeAppAction(rename);
            expect(projectStore.value?.dirty).toBe(false);

            const remove = {
                type: 'editMixerSnapshot',
                payload: { kind: 'delete', snapshotId: snapshot!.id },
            } as const;
            await executeAppAction(remove);
            expect(projectStore.value?.dirty).toBe(true);
            expect(getMixerSnapshots()).toEqual([]);

            markClean();
            await executeAppAction(remove);
            expect(projectStore.value?.dirty).toBe(false);
            expect(undoHistoryStore.value?.past).toEqual([]);

            projectStore.set({ ...projectStore.value!, loading: true });
            hydrateMixerSnapshots({ snapshots: [snapshot] });
            flushAutomergeStorageWrites();
            projectStore.set({ ...projectStore.value!, loading: false });
            expect(getMixerSnapshots()).toEqual([snapshot]);
            expect(projectStore.value?.dirty).toBe(false);
        } finally {
            clearHandlerRegistry();
            clearUndoHistory();
        }
    });

    it('marks dirty after committing a key-root change to project metadata', () => {
        expect(projectStore.value?.dirty).toBe(false);
        setProjectKeyRoot(7);
        flushAutomergeStorageWrites();

        expect(projectStore.value).toMatchObject({ keyRoot: 7, dirty: true });
        expect(getCrdtDoc<{ projectMeta: { keyRoot: number } }>('root')?.projectMeta.keyRoot).toBe(7);
    });

    it('marks dirty after committing a scale-name change to project metadata', () => {
        expect(projectStore.value?.dirty).toBe(false);
        setProjectScaleName('dorian');
        flushAutomergeStorageWrites();

        expect(projectStore.value).toMatchObject({ scaleName: 'dorian', dirty: true });
        expect(getCrdtDoc<{ projectMeta: { scaleName: string } }>('root')?.projectMeta.scaleName).toBe('dorian');
    });

    it('suppresses track, take-lane, tempo, committed loop, setlist and mixer snapshot dirty notifications throughout project loading', () => {
        projectStore.set({ ...projectStore.value!, loading: true });
        trackStore.set({
            ...defaultTrackState,
            tracks: [createTrack({ id: 'loading-track', name: 'Loaded', kind: 'audio' })],
        });
        publishSelectedTake();
        publishTempoCommit();
        publishLoopCommit();
        publishSetlistCommit();
        publishMixerSnapshotCommit();
        expect(projectStore.value?.dirty).toBe(false);

        projectStore.set({ ...projectStore.value!, loading: false });
        expect(projectStore.value?.dirty).toBe(false);
        publishTempoCommit();
        expect(projectStore.value?.dirty).toBe(true);
    });

    it('disposes the track, take-lane, tempo, committed loop, setlist and mixer snapshot subscriptions', () => {
        trackStore.set({
            ...defaultTrackState,
            tracks: [createTrack({ id: 'first-track', name: 'First', kind: 'audio' })],
        });
        expect(projectStore.value?.dirty).toBe(true);
        projectStore.set({ ...projectStore.value!, dirty: false });

        dispose?.();
        publishSelectedTake();
        publishTempoCommit();
        publishLoopCommit();
        publishSetlistCommit();
        publishMixerSnapshotCommit();
        expect(projectStore.value?.dirty).toBe(false);
        trackStore.set({
            ...defaultTrackState,
            tracks: [createTrack({ id: 'second-track', name: 'Second', kind: 'audio' })],
        });
        expect(projectStore.value?.dirty).toBe(false);
    });
});
