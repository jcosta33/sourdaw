import { logger } from '#/infra/logger/appLogger';
import { trackStore, vcaGroupStore, type Track } from '#/modules/Arrangement/stores';
import { normalizeTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';

import { type DormantVcaTrackCandidate, type VcaMigrationTrackCollection } from '../../../models/VcaTrackMigration';
import { arrangementStore, type ProjectTrack } from '../../../stores/arrangementStore';

import { migrateLegacyVcaGroups } from './migrateLegacyVcaGroups';

function buildLegacyVcaGroupIdMap(
    tracks: ReadonlyArray<{ id: string; vcaGroupId?: string | null }>
): Record<string, string | null> {
    const map: Record<string, string | null> = {};
    for (const track of tracks) {
        if (typeof track.vcaGroupId === 'string' && track.vcaGroupId.length > 0) {
            map[track.id] = track.vcaGroupId;
        }
    }
    return map;
}

function toCanonicalProjectVcaTrack(candidate: DormantVcaTrackCandidate): ProjectTrack {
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

function toCanonicalRuntimeVcaTrack(candidate: DormantVcaTrackCandidate): Track {
    const defaultAlternativeId = `${candidate.id}-alt-default`;
    const gain = Number.isFinite(candidate.gain) ? Math.max(0, candidate.gain) : 1.0;
    return normalizeTrack({
        id: candidate.id,
        name: candidate.name,
        kind: 'vca',
        muted: candidate.muted,
        soloed: candidate.soloed,
        gain,
        color: candidate.color,
        activeAlternativeId: defaultAlternativeId,
        alternatives: [{ id: defaultAlternativeId, name: 'Alternative 1', clips: [] }],
    });
}

function applyAssignments<TTrack extends { id: string; kind: string; vcaGroupId: string | null }>(
    tracks: readonly TTrack[],
    assignments: ReadonlyArray<{ trackId: string; vcaTrackId: string }>,
    vcaTracks: readonly TTrack[]
): TTrack[] {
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

export function migrateLoadedLegacyVcaGroups(): boolean {
    const trackState = trackStore.value;
    const arrState = arrangementStore.value;
    const legacyGroups = vcaGroupStore.value?.groups;
    if (!trackState || !arrState || arrState.vcaTracksMigrated === true) {
        return false;
    }
    if (!Array.isArray(legacyGroups) || legacyGroups.length === 0) {
        return false;
    }
    const alreadyHasVcaTrack =
        trackState.tracks.some((track) => track.kind === 'vca') ||
        arrState.arrangements.some((snapshot) => snapshot.tracks.tracks.some((track) => track.kind === 'vca'));
    if (alreadyHasVcaTrack) {
        arrangementStore.set({
            ...arrState,
            vcaTracksMigrated: true,
        });
        return false;
    }

    const trackCollections: VcaMigrationTrackCollection[] = [
        {
            collectionId: 'live',
            selectedTrackId: trackState.selectedTrackId,
            trackIds: trackState.tracks.map((track) => track.id),
            legacyVcaGroupIdByTrackId: buildLegacyVcaGroupIdMap(trackState.tracks),
        },
        ...arrState.arrangements.map((snapshot) => ({
            collectionId: snapshot.id,
            selectedTrackId: snapshot.tracks.selectedTrackId,
            trackIds: snapshot.tracks.tracks.map((track) => track.id),
            legacyVcaGroupIdByTrackId: buildLegacyVcaGroupIdMap(snapshot.tracks.tracks),
        })),
    ];

    const result = migrateLegacyVcaGroups({
        legacyGroups,
        trackCollections,
    });
    if (result.status !== 'ready') {
        logger.warn('[loadProject] Skipped legacy VCA group migration due to invalid legacy data', {
            errors: result.errors,
        });
        return false;
    }
    if (result.candidates.length === 0) {
        return false;
    }

    const assignmentsByCollectionId = new Map(
        result.collections.map((collection) => [collection.collectionId, collection.assignments])
    );
    const runtimeVcaTracks = result.candidates.map(toCanonicalRuntimeVcaTrack);
    const projectVcaTracks = result.candidates.map(toCanonicalProjectVcaTrack);

    const nextLiveTracks = applyAssignments(
        trackState.tracks,
        assignmentsByCollectionId.get('live') ?? [],
        runtimeVcaTracks
    );
    const nextArrangements = arrState.arrangements.map((snapshot) => ({
        ...snapshot,
        tracks: {
            ...snapshot.tracks,
            tracks: applyAssignments(
                snapshot.tracks.tracks,
                assignmentsByCollectionId.get(snapshot.id) ?? [],
                projectVcaTracks
            ),
        },
    }));

    setTrackStoreState({
        ...trackState,
        tracks: nextLiveTracks,
    });
    arrangementStore.set({
        ...arrState,
        arrangements: nextArrangements,
        vcaTracksMigrated: true,
    });
    return true;
}
