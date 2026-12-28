import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { loopStationProjectRevisionStore } from '#/modules/SessionLauncher/stores';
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
        dispose = initProjectDirtyTracking(loopStationProjectRevisionStore.subscribe);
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

    it('marks dirty for a committed Loop Station revision', () => {
        expect(projectStore.value?.dirty).toBe(false);
        publishLoopCommit();
        expect(projectStore.value?.dirty).toBe(true);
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

    it('suppresses track, take-lane, tempo and committed loop dirty notifications throughout project loading', () => {
        projectStore.set({ ...projectStore.value!, loading: true });
        trackStore.set({
            ...defaultTrackState,
            tracks: [createTrack({ id: 'loading-track', name: 'Loaded', kind: 'audio' })],
        });
        publishSelectedTake();
        publishTempoCommit();
        publishLoopCommit();
        expect(projectStore.value?.dirty).toBe(false);

        projectStore.set({ ...projectStore.value!, loading: false });
        expect(projectStore.value?.dirty).toBe(false);
        publishTempoCommit();
        expect(projectStore.value?.dirty).toBe(true);
    });

    it('disposes the track, take-lane, tempo and committed loop subscriptions', () => {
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
        expect(projectStore.value?.dirty).toBe(false);
        trackStore.set({
            ...defaultTrackState,
            tracks: [createTrack({ id: 'second-track', name: 'Second', kind: 'audio' })],
        });
        expect(projectStore.value?.dirty).toBe(false);
    });
});
