import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';

import { type StripSilenceActionSnapshot } from '../events/arrangementClipSnapshots';
import { getTrackState, type TrackState } from '../repositories/track/getTrackState';

import { clipAutomationLaneTransitionMatchesStore } from './clip/clipAutomationLaneTransitionMatchesStore';
import { getClipIdCensus } from './clipEditing/getClipIdCensus';
import { prepareClipSatelliteStateRestore } from './timeOperations/prepareClipSatelliteStateRestore';

export type StripSilenceStateRestorableInput = {
    expected: StripSilenceActionSnapshot;
    replacement: StripSilenceActionSnapshot;
};

function hasValidClipSets(expected: StripSilenceActionSnapshot, replacement: StripSilenceActionSnapshot): boolean {
    const affectedClipIds = expected.clipSatellites.map((entry) => entry.clipId);
    const replacementAffectedClipIds = replacement.clipSatellites.map((entry) => entry.clipId);
    const expectedClipIds = expected.clips.map((clip) => clip.id);
    const replacementClipIds = replacement.clips.map((clip) => clip.id);
    return (
        JSON.stringify(affectedClipIds) === JSON.stringify(replacementAffectedClipIds) &&
        new Set(affectedClipIds).size === affectedClipIds.length &&
        new Set(expectedClipIds).size === expectedClipIds.length &&
        new Set(replacementClipIds).size === replacementClipIds.length &&
        new Set(expected.clipOrder).size === expected.clipOrder.length &&
        new Set(replacement.clipOrder).size === replacement.clipOrder.length &&
        expectedClipIds.every((clipId) => expected.clipOrder.includes(clipId)) &&
        replacementClipIds.every((clipId) => replacement.clipOrder.includes(clipId)) &&
        expectedClipIds.every((clipId) => affectedClipIds.includes(clipId)) &&
        replacementClipIds.every((clipId) => affectedClipIds.includes(clipId))
    );
}

function hasExpectedGlobalPlacement(
    affectedClipIds: readonly string[],
    expected: StripSilenceActionSnapshot,
    state: TrackState
): boolean {
    const clipIdCensus = getClipIdCensus({ clipIds: [...affectedClipIds], state });
    return affectedClipIds.every((clipId) => {
        const expectedClip = expected.clips.find((clip) => clip.id === clipId);
        const occurrences = clipIdCensus.get(clipId) ?? [];
        if (!expectedClip) {
            return occurrences.length === 0;
        }
        const [only] = occurrences;
        return (
            occurrences.length === 1 &&
            only !== undefined &&
            only.location === 'active' &&
            only.trackId === expected.trackId
        );
    });
}

function trackClipsMatchSnapshot(
    clips: TrackState['tracks'][number]['clips'],
    affectedClipIds: readonly string[],
    expected: StripSilenceActionSnapshot
): boolean {
    const expectedClipIds = expected.clips.map((clip) => clip.id);
    const expectedIdSet = new Set(expectedClipIds);
    const allExpectedPresent = expected.clips.every((clip) =>
        clips.some((candidate) => candidate.id === clip.id && jsonValuesEqual(candidate, clip))
    );
    const hasUnexpectedAffectedClip = clips.some(
        (clip) => affectedClipIds.includes(clip.id) && !expectedIdSet.has(clip.id)
    );
    return allExpectedPresent && !hasUnexpectedAffectedClip;
}

/**
 * Same precondition `restoreStripSilenceState` writes against, kept as the sole
 * export of its own file so `handleRestoreStripSilenceState.validate` can
 * preflight a batch without mutating track, satellite, or automation stores.
 */
export function stripSilenceStateRestorable(
    { expected, replacement }: StripSilenceStateRestorableInput,
    state: TrackState | null = getTrackState()
): boolean {
    if (expected.trackId !== replacement.trackId || !hasValidClipSets(expected, replacement)) {
        return false;
    }

    const track = state?.tracks.find((candidate) => candidate.id === expected.trackId);
    if (!state || !track) {
        return false;
    }

    const affectedClipIds = expected.clipSatellites.map((entry) => entry.clipId);
    if (
        !hasExpectedGlobalPlacement(affectedClipIds, expected, state) ||
        !trackClipsMatchSnapshot(track.clips, affectedClipIds, expected)
    ) {
        return false;
    }

    const clipSatellitePreparation = prepareClipSatelliteStateRestore({
        version: 1,
        expected: { version: 1, entries: expected.clipSatellites },
        replacement: { version: 1, entries: replacement.clipSatellites },
    });
    if (clipSatellitePreparation.status !== 'ready') {
        return false;
    }

    return clipAutomationLaneTransitionMatchesStore(
        affectedClipIds,
        expected.clipAutomationLanes,
        replacement.clipAutomationLanes
    );
}
