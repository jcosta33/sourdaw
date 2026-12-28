import { beforeEach, describe, expect, it } from 'vitest';

import { defaultTrackState, defaultVcaGroupState, trackStore, vcaGroupStore } from '#/modules/Arrangement/stores';
import { createTrack, hydrateTracksForProject } from '#/modules/Arrangement/useCases';

import { arrangementStore, defaultArrangementStoreState } from '../../../../stores/arrangementStore';
import { hydrateArrangementTracks } from '../../fileIO/hydrateArrangementTracks';
import { serializeArrangementTracks } from '../../fileIO/serializeArrangementTracks';
import { applyLegacyVcaGroupMigration } from '../applyLegacyVcaGroupMigration';
import { hydrateArrangementStoreFromProjectData } from '../hydrateArrangementStoreFromProjectData';
import { isHydratableProjectData, type HydratableProjectData } from '../isHydratableProjectData';
import { migrateLoadedLegacyVcaGroups } from '../migrateLoadedLegacyVcaGroups';

function makeProjectData(overrides: Partial<HydratableProjectData> = {}): HydratableProjectData {
    return {
        version: 2,
        meta: {
            projectId: '11111111-1111-4111-8111-111111111111',
            name: 'VCA Migration Test',
            createdAt: 100,
            updatedAt: 200,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        arrangement: {
            tracks: [
                { id: 't1', name: 'Kick', kind: 'audio', clips: [], vcaGroupId: null },
                { id: 't2', name: 'Snare', kind: 'audio', clips: [], vcaGroupId: 'vca-drums' },
            ],
        },
        ...overrides,
    };
}

describe('applyLegacyVcaGroupMigration and VCA persistence round-trip', () => {
    beforeEach(() => {
        trackStore.set(defaultTrackState);
        vcaGroupStore.set(defaultVcaGroupState);
        arrangementStore.set(defaultArrangementStoreState);
    });

    it('migrates legacy vcaGroups into canonical vca tracks across root and arrangement snapshots', () => {
        const input = makeProjectData({
            vcaGroups: [{ id: 'vca-drums', name: 'Drums', gain: 0.7, muted: true, trackIds: ['t1', 't2'] }],
            arrangements: [
                {
                    id: 'arr-1',
                    name: 'Main',
                    tracks: {
                        selectedTrackId: 't1',
                        tracks: [{ id: 't1', name: 'Kick', kind: 'audio', clips: [], vcaGroupId: null }],
                    },
                },
            ],
        });

        const first = applyLegacyVcaGroupMigration(input);
        expect(first.migrated).toBe(true);
        expect(first.data.vcaTracksMigrated).toBe(true);
        expect(first.data.arrangement.tracks.map((t) => `${t.id}:${t.kind}`)).toEqual([
            't1:audio',
            't2:audio',
            'vca-drums:vca',
        ]);
        expect(first.data.arrangement.tracks.find((t) => t.id === 't1')?.vcaGroupId).toBe('vca-drums');
        expect(first.data.arrangements?.[0]?.tracks?.tracks.map((t) => `${t.id}:${t.kind}`)).toEqual([
            't1:audio',
            'vca-drums:vca',
        ]);
        expect(first.data.arrangements?.[0]?.tracks?.selectedTrackId).toBe('t1');

        // Re-running on migrated output is a strict no-op (no duplicates).
        const second = applyLegacyVcaGroupMigration(first.data);
        expect(second.migrated).toBe(false);
        expect(second.data).toBe(first.data);
    });

    it('stays migrated when vcaTracksMigrated is true even if all VCA tracks were later deleted', () => {
        const input = makeProjectData({
            vcaTracksMigrated: true,
            vcaGroups: [{ id: 'vca-drums', name: 'Drums', gain: 0.7, muted: false, trackIds: ['t1'] }],
        });

        const result = applyLegacyVcaGroupMigration(input);
        expect(result.migrated).toBe(false);
        expect(result.data.arrangement.tracks.some((t) => t.kind === 'vca')).toBe(false);
    });

    it('skips migration safely when legacy vcaGroups are malformed', () => {
        const input = makeProjectData({
            vcaGroups: [{ id: '', name: 'Broken', gain: Number.NaN, muted: false, trackIds: [] }],
        });

        const result = applyLegacyVcaGroupMigration(input);
        expect(result.migrated).toBe(false);
        expect(result.data).toBe(input);
    });

    it('round-trips canonical vca tracks through serializeArrangementTracks and hydrateArrangementTracks with no audio path', () => {
        const vca = { ...createTrack({ id: 'vca-1', name: 'VCA 1', kind: 'vca' }), gain: 0.6 };
        const serialized = serializeArrangementTracks([vca]);
        expect(serialized[0]?.kind).toBe('vca');
        expect(serialized[0]?.outputId).toBe('');
        expect(serialized[0]?.clips).toEqual([]);

        const projectData = makeProjectData({
            arrangement: { tracks: serialized },
            vcaTracksMigrated: true,
        });
        expect(isHydratableProjectData(projectData)).toBe(true);

        const hydrated = hydrateArrangementTracks(serialized);
        expect(hydrated[0]?.kind).toBe('vca');
        expect(hydrated[0]?.gain).toBe(0.6);
        expect(hydrated[0]?.outputId).toBe('');
        expect(hydrated[0]?.armed).toBe(false);
        expect(hydrated[0]?.clips).toEqual([]);
        expect(hydrated[0]?.devices).toEqual([]);
        expect(hydrated[0]?.sends).toEqual([]);
    });

    it('migrates CRDT-loaded legacy vcaGroups once via migrateLoadedLegacyVcaGroups', () => {
        hydrateTracksForProject({
            tracks: [createTrack({ id: 't1', name: 'Kick', kind: 'audio' })],
        });
        vcaGroupStore.set({
            groups: [{ id: 'vca-1', name: 'Drums VCA', gain: 0.5, muted: true, trackIds: ['t1'] }],
        });
        arrangementStore.set({
            ...defaultArrangementStoreState,
            arrangements: [
                {
                    ...defaultArrangementStoreState.arrangements[0]!,
                    tracks: {
                        tracks: hydrateArrangementTracks([
                            { id: 't1', name: 'Kick', kind: 'audio', clips: [], vcaGroupId: null },
                        ]),
                        selectedTrackId: null,
                    },
                },
            ],
        });

        expect(migrateLoadedLegacyVcaGroups()).toBe(true);
        expect(trackStore.value?.tracks.map((t) => `${t.id}:${t.kind}`)).toEqual(['t1:audio', 'vca-1:vca']);
        expect(trackStore.value?.tracks.find((t) => t.id === 't1')?.vcaGroupId).toBe('vca-1');
        expect(arrangementStore.value?.vcaTracksMigrated).toBe(true);

        // Second run is a no-op.
        expect(migrateLoadedLegacyVcaGroups()).toBe(false);
        expect(trackStore.value?.tracks.filter((t) => t.kind === 'vca')).toHaveLength(1);
    });

    it('preserves vcaTracksMigrated when hydrating from project data', () => {
        const input = makeProjectData({
            vcaGroups: [{ id: 'vca-drums', name: 'Drums', gain: 0.8, muted: false, trackIds: ['t1', 't2'] }],
        });
        hydrateArrangementStoreFromProjectData({ data: input });

        expect(arrangementStore.value?.vcaTracksMigrated).toBe(true);
        expect(trackStore.value?.tracks.some((t) => t.id === 'vca-drums' && t.kind === 'vca')).toBe(true);
    });

    it('never assigns vcaGroupId to master tracks during file or CRDT migration', () => {
        const input = makeProjectData({
            arrangement: {
                tracks: [
                    { id: 't1', name: 'Kick', kind: 'audio', clips: [], vcaGroupId: null },
                    { id: 'master', name: 'Master', kind: 'master', clips: [], vcaGroupId: null },
                ],
            },
            vcaGroups: [{ id: 'vca-drums', name: 'Drums', gain: 0.8, muted: false, trackIds: ['t1', 'master'] }],
        });

        const fileResult = applyLegacyVcaGroupMigration(input);
        expect(fileResult.migrated).toBe(true);
        expect(fileResult.data.arrangement.tracks.find((t) => t.id === 't1')?.vcaGroupId).toBe('vca-drums');
        expect(fileResult.data.arrangement.tracks.find((t) => t.id === 'master')?.vcaGroupId).toBeNull();

        hydrateTracksForProject({
            tracks: [
                createTrack({ id: 't1', name: 'Kick', kind: 'audio' }),
                createTrack({ id: 'master', name: 'Master', kind: 'master' }),
            ],
        });
        vcaGroupStore.set({
            groups: [{ id: 'vca-drums', name: 'Drums', gain: 0.8, muted: false, trackIds: ['t1', 'master'] }],
        });
        arrangementStore.set({
            ...defaultArrangementStoreState,
            arrangements: [
                {
                    ...defaultArrangementStoreState.arrangements[0]!,
                    tracks: {
                        tracks: hydrateArrangementTracks([
                            { id: 't1', name: 'Kick', kind: 'audio', clips: [], vcaGroupId: null },
                            { id: 'master', name: 'Master', kind: 'master', clips: [], vcaGroupId: null },
                        ]),
                        selectedTrackId: null,
                    },
                },
            ],
        });

        expect(migrateLoadedLegacyVcaGroups()).toBe(true);
        expect(trackStore.value?.tracks.find((t) => t.id === 't1')?.vcaGroupId).toBe('vca-drums');
        expect(trackStore.value?.tracks.find((t) => t.id === 'master')?.vcaGroupId).toBeNull();
    });

    it('stamps vcaTracksMigrated when a canonical vca track already exists so later deletion does not resurrect legacy groups', () => {
        const existingVca = serializeArrangementTracks([
            createTrack({ id: 'vca-existing', name: 'Existing VCA', kind: 'vca' }),
        ])[0]!;
        const input = makeProjectData({
            arrangement: {
                tracks: [{ id: 't1', name: 'Kick', kind: 'audio', clips: [], vcaGroupId: 'vca-existing' }, existingVca],
            },
            vcaGroups: [{ id: 'vca-drums', name: 'Drums', gain: 0.8, muted: false, trackIds: ['t1'] }],
        });

        const first = applyLegacyVcaGroupMigration(input);
        expect(first.migrated).toBe(false);
        expect(first.data.vcaTracksMigrated).toBe(true);
        expect(first.data.arrangement.tracks.filter((t) => t.kind === 'vca')).toHaveLength(1);

        // Simulate user deleting all VCA tracks and reopening the saved project.
        const afterDeletingVca: HydratableProjectData = {
            ...first.data,
            arrangement: {
                tracks: first.data.arrangement.tracks.filter((t) => t.kind !== 'vca'),
            },
        };
        const reopened = applyLegacyVcaGroupMigration(afterDeletingVca);
        expect(reopened.migrated).toBe(false);
        expect(reopened.data.arrangement.tracks.some((t) => t.kind === 'vca')).toBe(false);

        // CRDT load path also stamps vcaTracksMigrated when a canonical VCA already exists.
        hydrateTracksForProject({
            tracks: [
                createTrack({ id: 't1', name: 'Kick', kind: 'audio' }),
                createTrack({ id: 'vca-existing', name: 'Existing VCA', kind: 'vca' }),
            ],
        });
        vcaGroupStore.set({
            groups: [{ id: 'vca-drums', name: 'Drums', gain: 0.8, muted: false, trackIds: ['t1'] }],
        });
        arrangementStore.set(defaultArrangementStoreState);

        expect(migrateLoadedLegacyVcaGroups()).toBe(false);
        expect(arrangementStore.value?.vcaTracksMigrated).toBe(true);
        expect(trackStore.value?.tracks.filter((t) => t.kind === 'vca')).toHaveLength(1);
    });

    it('clamps negative legacy VCA group gain to 0 during migration', () => {
        const input = makeProjectData({
            arrangement: {
                tracks: [{ id: 't1', name: 'Kick', kind: 'audio', clips: [], vcaGroupId: null }],
            },
            vcaGroups: [{ id: 'vca-neg', name: 'Negative Gain', gain: -0.5, muted: false, trackIds: ['t1'] }],
        });

        const result = applyLegacyVcaGroupMigration(input);
        expect(result.migrated).toBe(true);
        const migratedVca = result.data.arrangement.tracks.find((t) => t.id === 'vca-neg');
        expect(migratedVca?.kind).toBe('vca');
        expect(migratedVca?.gain).toBe(0);
    });
});
