import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { markerStore, sanitizeTrackSnapshot, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { restoreArrangementMetadataSnapshot, restoreTrackSnapshot } from '#/modules/Arrangement/useCases';
import { restoreAutomationSnapshot } from '#/modules/Automation/useCases';
import { setMidiStoreState } from '#/modules/MIDI/useCases';
import { arrangementStore } from '#/modules/Project/stores';
import { committedLoopStationStore } from '#/modules/SessionLauncher/stores';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import { restoreTimelineMapSnapshot, restoreTransportSnapshot } from '#/modules/Transport/useCases';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';
import {
    isCommittedLoopStation,
    readCommittedLoopStation,
    type CommittedLoopSlot,
} from '#/utils/loopStationProjectData';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type ProjectSnapshot } from '../../../models/ProjectVersion';

import { getActiveCheckpointOwnerId } from './getActiveCheckpointOwnerId';

type SnapshotRecord = Pick<ProjectSnapshot, 'data' | 'ownerProjectId'>;

const LOOP_RESTORE_REFUSAL =
    'This version cannot be restored because it would drop or orphan committed Loop Station loops.';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function hasAudioTrack(tracks: readonly { id: string; kind: string }[], trackId: string): boolean {
    return tracks.some((track) => track.id === trackId && track.kind === 'audio');
}

function loopOwnerTrackSurvivesRestore(target: Record<string, unknown>, trackId: string): boolean {
    let activeTracks = trackStore.value?.tracks ?? [];
    if (target.tracks) {
        activeTracks = sanitizeTrackSnapshot(target.tracks).tracks;
    }
    if (hasAudioTrack(activeTracks, trackId)) {
        return true;
    }
    const state = arrangementStore.value;
    if (!state) {
        return false;
    }
    return state.arrangements.some(
        (arrangement) =>
            arrangement.id !== state.activeArrangementId && hasAudioTrack(arrangement.tracks.tracks, trackId)
    );
}

function loopGuardApplies(
    parsed: Record<string, unknown>,
    currentSlots: readonly CommittedLoopSlot[],
    hasRestorableField: boolean
): boolean {
    if (Object.hasOwn(parsed, 'loopStation')) {
        return true;
    }
    return hasRestorableField && (currentSlots.length > 0 || Object.hasOwn(parsed, 'tracks'));
}

function committedLoopsSurviveRestore(
    target: Record<string, unknown>,
    currentSlots: readonly CommittedLoopSlot[]
): boolean {
    const targetLoopStation = target.loopStation;
    if (targetLoopStation === undefined) {
        if (currentSlots.length > 0) {
            return false;
        }
    } else {
        if (!isCommittedLoopStation(targetLoopStation)) {
            return false;
        }
        const normalizedTargetSlots = readCommittedLoopStation(targetLoopStation).slots;
        const targetIsPreserved = normalizedTargetSlots.every((targetSlot) =>
            currentSlots.some((slot) => slot.id === targetSlot.id && jsonValuesEqual(slot, targetSlot))
        );
        if (!targetIsPreserved) {
            return false;
        }
    }
    return currentSlots.every((slot) => loopOwnerTrackSurvivesRestore(target, slot.trackId));
}

function readSnapshot(value: unknown): SnapshotRecord | null {
    if (!isRecord(value)) {
        return null;
    }

    const { data, ownerProjectId } = value;
    if (typeof data !== 'string' || typeof ownerProjectId !== 'string') {
        return null;
    }

    return { data, ownerProjectId };
}

function restoreSnapshotFields(parsed: Record<string, unknown>): void {
    if (parsed.tempoMap) {
        // Restored before the transport so a playing reposition reads
        // the version's map, not the pre-restore one. The legacy
        // snapshot never captured time signatures, so the live map is
        // held — the tempo-map restore must not invent or erase them.
        restoreTimelineMapSnapshot({
            tempoMap: parsed.tempoMap,
            timeSignatureMap: timeSignatureMapStore.value ?? undefined,
        });
    }
    if (parsed.tracks) {
        restoreTrackSnapshot(parsed.tracks, { settleInterruptedFreezes: true });
    }
    if (parsed.markers || parsed.takeLanes) {
        // The metadata route writes both sections; a field the payload
        // omits holds its live state so it survives untouched.
        restoreArrangementMetadataSnapshot({
            markers: parsed.markers ?? markerStore.value ?? undefined,
            takeLanes: parsed.takeLanes ?? takeLaneStore.value ?? undefined,
        });
    }
    if (parsed.transport) {
        restoreTransportSnapshot(parsed.transport);
    }
    if (parsed.midi) {
        setMidiStoreState(parsed.midi);
    }
    if (parsed.automation) {
        restoreAutomationSnapshot(parsed.automation);
    }
}

/**
 * Restore a snapshot into the project stores.
 */
export const restoreSnapshot = inject({ logger })(
    ({ logger }) =>
        function restoreSnapshot(value: unknown): boolean {
            const snapshot = readSnapshot(value);
            const ownerProjectId = getActiveCheckpointOwnerId();
            if (!snapshot || !ownerProjectId || snapshot.ownerProjectId !== ownerProjectId || !snapshot.data) {
                return false;
            }

            let parsed: Record<string, unknown>;
            try {
                const candidate: unknown = JSON.parse(snapshot.data);
                if (!isRecord(candidate)) {
                    logger.warn('Snapshot data is not a valid object — skipping restore');
                    return false;
                }
                parsed = candidate;
            } catch (error) {
                logger.error(new Error('Corrupt snapshot — failed to parse', { cause: error }));
                return false;
            }

            // A payload written before #5108 carries no tempoMap or takeLanes.
            // The omission is tolerated: those fields restore only when the
            // payload carries them, so an old snapshot never invents historical
            // tempo or comp state and the live timeline state stands.
            const hasRestorableField = [
                'tracks',
                'markers',
                'transport',
                'midi',
                'automation',
                'tempoMap',
                'takeLanes',
            ].some((key) => parsed[key] !== null && parsed[key] !== undefined);
            const currentLoopSlots = committedLoopStationStore.value?.slots ?? [];
            if (
                loopGuardApplies(parsed, currentLoopSlots, hasRestorableField) &&
                !committedLoopsSurviveRestore(parsed, currentLoopSlots)
            ) {
                logger.warn('Refusing version restore: it would drop or orphan committed Loop Station loops.');
                notifyUser(LOOP_RESTORE_REFUSAL, 'warning');
                return false;
            }
            if (!hasRestorableField) {
                return false;
            }

            restoreSnapshotFields(parsed);

            return true;
        }
);
