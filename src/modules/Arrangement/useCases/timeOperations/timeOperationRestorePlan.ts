import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { hasExactAudioSourceFields } from '#/utils/hasExactAudioSourceFields';

import { type Clip, type Track } from '../../models/Track';
import { getHeldClips } from '../../models/TrackAlternativeClips';
import { type TrackState } from '../../repositories/track/getTrackState';
import { collectLiveClipIds } from '../../services/collectLiveClipIds';

import { clipSatelliteStateCodec } from './clipSatelliteStateCodec';
import { type CombinedStateRestorePlan } from './combinedStateRestorePlan';
import { deletedRightSurvivorClip } from './deletedRightSurvivorClip';
import { isValidClipSatelliteStateRestorePlan } from './isValidClipSatelliteStateRestorePlan';
import { readTimeOperationRestorePlan } from './readTimeOperationRestorePlan';
import { timeOperationDependencies } from './timeOperationDependencies';
import { timeOperationStateCodec } from './timeOperationStateCodec';

function takeRetirementsMatchDeletedRange(
    plan: CombinedStateRestorePlan,
    range: { startBeat: number; endBeat: number }
): boolean {
    if (plan.takeLanes === null) {
        return true;
    }
    const localBefore = plan.takeLanes.appliedEffect === 'restore' ? plan.local.replacement : plan.local.expected;
    const localAfter = plan.takeLanes.appliedEffect === 'restore' ? plan.local.expected : plan.local.replacement;
    const before = timeOperationStateCodec.decodeTrackState(localBefore.trackState);
    const after = timeOperationStateCodec.decodeTrackState(localAfter.trackState);
    if (!before || !after) {
        return false;
    }
    const afterIds = collectLiveClipIds(after.tracks);
    // A right fragment can replace its source id without erasing its material.
    // Only a clip wholly inside the original delete span belongs to retirement.
    // Erased means held before and not after, so both sides read held clips.
    const erasedIds = new Set(
        before.tracks.flatMap((track) =>
            getHeldClips(track)
                .filter(
                    (clip) =>
                        clip.startBeat >= range.startBeat && clip.endBeat <= range.endBeat && !afterIds.has(clip.id)
                )
                .map((clip) => clip.id)
        )
    );
    return (
        erasedIds.size === plan.takeLanes.removedClipIds.length &&
        plan.takeLanes.removedClipIds.every((id) => erasedIds.has(id))
    );
}

/** Satellite writes follow erased clips and surviving re-keyed sources, never every shifted clip. */
function rightSurvivorMatches(candidate: Clip, original: Clip, expected: Clip): boolean {
    if (!hasExactAudioSourceFields(original) || !hasExactAudioSourceFields(candidate)) {
        return false;
    }
    if (original.type !== 'audio') {
        return timeOperationStateCodec.valuesEqual(candidate, expected);
    }
    if (!Object.hasOwn(candidate, 'audioOffsetSeconds')) {
        return (
            !Object.hasOwn(original, 'audioOffsetSeconds') && timeOperationStateCodec.valuesEqual(candidate, expected)
        );
    }
    const sourceFields = new Set([
        'audioOffsetSeconds',
        'audioUnwrappedOffsetSeconds',
        'audioLoopStartSeconds',
        'audioLoopPassEntrySeconds',
        'audioLoopPassOriginBeat',
    ]);
    function ownerFacets(clip: Clip) {
        return Object.fromEntries(Object.entries(clip).filter(([key]) => !sourceFields.has(key)));
    }
    let expectedOwner = expected;
    if (original.loopEnabled) {
        expectedOwner = {
            ...expected,
            loopLength: projectClipLoopExpansion({
                clipDurationBeats: original.endBeat - original.startBeat,
                configuredLoopLengthBeats: original.loopLength,
                loopEnabled: true,
            }).loopLengthBeats,
        };
    }
    // The saved clock may no longer exist. Source-cut production proves source
    // seconds; satellite authority proves this exact range-derived owner.
    return timeOperationStateCodec.valuesEqual(ownerFacets(candidate), ownerFacets(expectedOwner));
}

function collectDeletedSatelliteNextClips(track: Track, nextTrack: Track): ReadonlyMap<string, readonly Clip[]> {
    const nextClipsByClipId = new Map<string, readonly Clip[]>();
    for (const clip of track.clips) {
        nextClipsByClipId.set(clip.id, nextTrack.clips);
    }
    for (const alternative of track.alternatives) {
        if (alternative.id === track.activeAlternativeId) {
            continue;
        }
        const nextClips = nextTrack.alternatives.find((candidate) => candidate.id === alternative.id)?.clips ?? [];
        for (const clip of alternative.clips) {
            nextClipsByClipId.set(clip.id, nextClips);
        }
    }
    return nextClipsByClipId;
}

type DeletedSatelliteOwnerContext = {
    beforeIds: ReadonlySet<string>;
    afterIdCounts: ReadonlyMap<string, number>;
    range: { startBeat: number; endBeat: number };
    duration: number;
    owners: Set<string>;
};

function collectDeletedSatelliteRightSurvivorOwners(
    input: DeletedSatelliteOwnerContext & { clip: Clip; nextClips: readonly Clip[] }
): void {
    const { clip, nextClips, beforeIds, afterIdCounts, range, duration, owners } = input;
    // Only the exact right survivor produced by Delete Time owns the
    // source's satellites. A changed local id alone is no authority.
    const survivors = nextClips.filter(
        (candidate) =>
            !beforeIds.has(candidate.id) &&
            afterIdCounts.get(candidate.id) === 1 &&
            rightSurvivorMatches(candidate, clip, deletedRightSurvivorClip(clip, candidate.id, range, duration))
    );
    const survivor = survivors[0];
    if (survivors.length === 1 && survivor) {
        owners.add(clip.id);
        owners.add(survivor.id);
    }
}

function countHeldClipIds(tracks: readonly Track[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const track of tracks) {
        for (const clip of getHeldClips(track)) {
            counts.set(clip.id, (counts.get(clip.id) ?? 0) + 1);
        }
    }
    return counts;
}

function collectDeletedSatelliteOwnersForTrack(input: {
    track: Track;
    nextTrack: Track;
    afterIds: ReadonlySet<string>;
    context: DeletedSatelliteOwnerContext;
}): void {
    const { track, nextTrack, afterIds, context } = input;
    const nextClipsByClipId = collectDeletedSatelliteNextClips(track, nextTrack);
    for (const clip of getHeldClips(track)) {
        if (
            afterIds.has(clip.id) ||
            clip.startBeat < context.range.startBeat ||
            clip.startBeat >= context.range.endBeat
        ) {
            continue;
        }
        if (!hasExactAudioSourceFields(clip)) {
            continue;
        }
        if (clip.endBeat <= context.range.endBeat) {
            context.owners.add(clip.id);
            continue;
        }
        collectDeletedSatelliteRightSurvivorOwners({
            ...context,
            clip,
            nextClips: nextClipsByClipId.get(clip.id) ?? [],
        });
    }
}

function deletedSatelliteOwners(
    before: TrackState,
    after: TrackState,
    range: { startBeat: number; endBeat: number }
): ReadonlySet<string> {
    const owners = new Set<string>();
    const beforeIds = collectLiveClipIds(before.tracks);
    const afterIds = collectLiveClipIds(after.tracks);
    const afterIdCounts = countHeldClipIds(after.tracks);
    const duration = range.endBeat - range.startBeat;
    const context: DeletedSatelliteOwnerContext = {
        beforeIds,
        afterIdCounts,
        range,
        duration,
        owners,
    };
    for (const track of before.tracks) {
        const nextTrack = after.tracks.find((candidate) => candidate.id === track.id);
        if (!nextTrack) {
            continue;
        }
        collectDeletedSatelliteOwnersForTrack({ track, nextTrack, afterIds, context });
    }
    return owners;
}

function satelliteWritesMatchDeletedRange(
    plan: CombinedStateRestorePlan,
    range: { startBeat: number; endBeat: number }
): boolean {
    if (plan.clipSatellites === null) {
        return true;
    }
    const satellites = clipSatelliteStateCodec.decodeRestorePlan(plan.clipSatellites);
    const expected = timeOperationStateCodec.decodeTrackState(plan.local.expected.trackState);
    const replacement = timeOperationStateCodec.decodeTrackState(plan.local.replacement.trackState);
    if (!satellites || !expected || !replacement) {
        return false;
    }
    const writes = satellites.expected.entries.filter(
        (entry, index) => !timeOperationStateCodec.valuesEqual(entry, satellites.replacement.entries[index])
    );
    // The same saved plan runs in either direction. Each direction must be
    // justified by one complete captured deletion, rather than unioning ids
    // from contradictory interpretations of the two snapshots.
    return [
        deletedSatelliteOwners(expected, replacement, range),
        deletedSatelliteOwners(replacement, expected, range),
    ].some((owners) => writes.every((entry) => owners.has(entry.clipId)));
}
/** Validate a persisted replay plan without consulting or writing live project state. */
export const timeOperationRestorePlan = {
    isValid(value: unknown, deletedRange?: { startBeat: number; endBeat: number }): boolean {
        const { savedRestorePlanValidators: validators } = timeOperationDependencies.read(
            'timeOperationRestorePlan.isValid'
        );
        const plan = readTimeOperationRestorePlan(value);
        return (
            plan !== null &&
            (deletedRange === undefined ||
                (takeRetirementsMatchDeletedRange(plan, deletedRange) &&
                    satelliteWritesMatchDeletedRange(plan, deletedRange))) &&
            (plan.automation === null || validators.automation(plan.automation)) &&
            (plan.midi === null || validators.midi(plan.midi)) &&
            (plan.timelineMap === null || validators.timelineMap(plan.timelineMap)) &&
            (plan.clipSatellites === null || isValidClipSatelliteStateRestorePlan(plan.clipSatellites))
        );
    },
};
