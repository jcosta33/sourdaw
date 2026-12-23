import { logger } from '#/infra/logger/appLogger';

import { type DormantVcaTrackCandidate, type VcaMigrationTrackCollection } from '../../../models/VcaTrackMigration';

import {
    type HydratableArrangementSnapshot,
    type HydratableProjectData,
    type HydratableProjectTrack,
} from './isHydratableProjectData';
import { migrateLegacyVcaGroups } from './migrateLegacyVcaGroups';

type ApplyLegacyVcaGroupMigrationResult = {
    data: HydratableProjectData;
    migrated: boolean;
};

function hasCanonicalVcaTrack(tracks: readonly HydratableProjectTrack[]): boolean {
    return tracks.some((track) => track.kind === 'vca');
}

function buildLegacyVcaGroupIdMap(tracks: readonly HydratableProjectTrack[]): Record<string, string | null> {
    const map: Record<string, string | null> = {};
    for (const track of tracks) {
        if (typeof track.vcaGroupId === 'string' && track.vcaGroupId.length > 0) {
            map[track.id] = track.vcaGroupId;
        }
    }
    return map;
}

function toCanonicalHydratableVcaTrack(candidate: DormantVcaTrackCandidate): HydratableProjectTrack {
    const defaultAlternativeId = `${candidate.id}-alt-default`;
    const gain = Number.isFinite(candidate.gain) ? Math.max(0, candidate.gain) : 1.0;
    return {
        id: candidate.id,
        name: candidate.name,
        kind: 'vca',
        muted: candidate.muted,
        soloed: candidate.soloed,
        armed: false,
        gain,
        pan: 0,
        color: candidate.color,
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: '',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: defaultAlternativeId,
        alternatives: [{ id: defaultAlternativeId, name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function applyCollectionMigration(
    tracks: readonly HydratableProjectTrack[],
    assignments: ReadonlyArray<{ trackId: string; vcaTrackId: string }>,
    vcaTracks: readonly HydratableProjectTrack[]
): HydratableProjectTrack[] {
    const assignmentByTrackId = new Map(assignments.map((entry) => [entry.trackId, entry.vcaTrackId]));
    const updatedTracks = tracks.map((track) => {
        if (track.kind === 'vca' || track.kind === 'master') {
            return track;
        }
        const assignedVcaId = assignmentByTrackId.get(track.id);
        if (assignedVcaId === undefined || track.vcaGroupId === assignedVcaId) {
            return track;
        }
        return { ...track, vcaGroupId: assignedVcaId };
    });
    return [...updatedTracks, ...vcaTracks.map((vcaTrack) => structuredClone(vcaTrack))];
}

function migrateArrangementSnapshots(
    arrangements: readonly HydratableArrangementSnapshot[] | undefined,
    assignmentsByCollectionId: ReadonlyMap<string, ReadonlyArray<{ trackId: string; vcaTrackId: string }>>,
    vcaTracks: readonly HydratableProjectTrack[]
): HydratableArrangementSnapshot[] | undefined {
    if (!arrangements) {
        return undefined;
    }
    return arrangements.map((snapshot) => {
        if (!snapshot.tracks) {
            return snapshot;
        }
        const assignments = assignmentsByCollectionId.get(snapshot.id) ?? [];
        return {
            ...snapshot,
            tracks: {
                ...snapshot.tracks,
                tracks: applyCollectionMigration(snapshot.tracks.tracks, assignments, vcaTracks),
            },
        };
    });
}

export function applyLegacyVcaGroupMigration(data: HydratableProjectData): ApplyLegacyVcaGroupMigrationResult {
    if (data.vcaTracksMigrated === true) {
        return { data, migrated: false };
    }
    if (!Array.isArray(data.vcaGroups) || data.vcaGroups.length === 0) {
        return { data, migrated: false };
    }
    const alreadyHasVcaTrack =
        hasCanonicalVcaTrack(data.arrangement.tracks) ||
        (data.arrangements ?? []).some((snapshot) =>
            snapshot.tracks ? hasCanonicalVcaTrack(snapshot.tracks.tracks) : false
        );
    if (alreadyHasVcaTrack) {
        return { data: { ...data, vcaTracksMigrated: true }, migrated: false };
    }

    const trackCollections: VcaMigrationTrackCollection[] = [
        {
            collectionId: 'root',
            selectedTrackId: null,
            trackIds: data.arrangement.tracks.map((track) => track.id),
            legacyVcaGroupIdByTrackId: buildLegacyVcaGroupIdMap(data.arrangement.tracks),
        },
        ...(data.arrangements ?? [])
            .filter(
                (
                    snapshot
                ): snapshot is HydratableArrangementSnapshot & {
                    tracks: NonNullable<HydratableArrangementSnapshot['tracks']>;
                } => Boolean(snapshot.tracks)
            )
            .map((snapshot) => ({
                collectionId: snapshot.id,
                selectedTrackId: snapshot.tracks.selectedTrackId,
                trackIds: snapshot.tracks.tracks.map((track) => track.id),
                legacyVcaGroupIdByTrackId: buildLegacyVcaGroupIdMap(snapshot.tracks.tracks),
            })),
    ];

    const result = migrateLegacyVcaGroups({
        legacyGroups: data.vcaGroups,
        trackCollections,
    });
    if (result.status !== 'ready') {
        logger.warn('[projectPersistence] Skipped legacy VCA group migration due to invalid legacy data', {
            errors: result.errors,
        });
        return { data, migrated: false };
    }
    if (result.candidates.length === 0) {
        return { data, migrated: false };
    }

    const vcaTracks = result.candidates.map(toCanonicalHydratableVcaTrack);
    const assignmentsByCollectionId = new Map(
        result.collections.map((collection) => [collection.collectionId, collection.assignments])
    );
    const nextRootTracks = applyCollectionMigration(
        data.arrangement.tracks,
        assignmentsByCollectionId.get('root') ?? [],
        vcaTracks
    );
    const nextArrangements = migrateArrangementSnapshots(data.arrangements, assignmentsByCollectionId, vcaTracks);

    const migratedData: HydratableProjectData = {
        ...data,
        arrangement: { ...data.arrangement, tracks: nextRootTracks },
        vcaTracksMigrated: true,
    };
    if (nextArrangements !== undefined) {
        migratedData.arrangements = nextArrangements;
    }

    return {
        data: migratedData,
        migrated: true,
    };
}
