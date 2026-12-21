import {
    audioSourceSnapshotAtBeat,
    type AudioSourceSnapshot,
    type AudioSourceTile,
    getAudioSourcePositionSeconds,
} from '#/utils/audioSourceTime';

import { type CompRegion, type Take } from '../../models/TakeLane';
import { type Clip } from '../../models/Track';
import { consumedStretchFactor } from '../clipEditing/consumedStretchFactor';
import { type TakeReKeyLaneTransition } from '../comping/takeReKeyTransition';
import { liveTempoTimeline } from '../liveTempoTimeline';

type SplitAudioInsertBasis = {
    fragmentClipId: string;
    sourceClip: Clip;
};

type InsertTimeWindow = {
    atBeat: number;
    durationBeats: number;
};

function rebaseSplitAudioSourceSnapshot(
    snapshot: AudioSourceSnapshot,
    sourceClip: Clip,
    operation: InsertTimeWindow
): AudioSourceSnapshot {
    const targetStartBeat = operation.atBeat + operation.durationBeats;
    if (snapshot.startBeat >= targetStartBeat) {
        return snapshot;
    }
    const preInsertSnapshot: AudioSourceSnapshot = {
        ...snapshot,
        startBeat: snapshot.startBeat - operation.durationBeats,
        loopOriginBeat: snapshot.loopOriginBeat - operation.durationBeats,
        audioLoopPassOriginBeat: snapshot.audioLoopPassOriginBeat - operation.durationBeats,
    };
    const rebased = audioSourceSnapshotAtBeat(
        preInsertSnapshot,
        operation.atBeat,
        consumedStretchFactor(sourceClip),
        sourceClip.loopEnabled ?? false,
        liveTempoTimeline.secondsAtBeat
    );
    if (!rebased) {
        return snapshot;
    }
    return {
        ...rebased,
        startBeat: targetStartBeat,
        loopOriginBeat: snapshot.loopOriginBeat,
        audioLoopPassOriginBeat: snapshot.audioLoopPassOriginBeat,
    };
}

function rebaseSplitTakePassOrigin(take: Take, splitRecord: SplitAudioInsertBasis, operation: InsertTimeWindow): Take {
    const targetStartBeat = operation.atBeat + operation.durationBeats;
    if (
        take.passOriginBeat === undefined ||
        take.passOriginSourceSeconds === undefined ||
        take.passOriginBeat >= targetStartBeat
    ) {
        return take;
    }
    const preInsertOriginBeat = take.passOriginBeat - operation.durationBeats;
    const elapsedSeconds =
        liveTempoTimeline.secondsAtBeat(operation.atBeat) - liveTempoTimeline.secondsAtBeat(preInsertOriginBeat);
    return {
        ...take,
        passOriginBeat: targetStartBeat,
        passOriginSourceSeconds: getAudioSourcePositionSeconds(
            take.passOriginSourceSeconds,
            elapsedSeconds,
            consumedStretchFactor(splitRecord.sourceClip)
        ),
    };
}

function rebaseSplitRegionAudioSource(
    region: CompRegion,
    takeById: ReadonlyMap<string, Take>,
    splitByFragmentId: ReadonlyMap<string, SplitAudioInsertBasis>,
    operation: InsertTimeWindow
): CompRegion {
    if (!region.audioSource) {
        return region;
    }
    const take = takeById.get(region.takeId);
    const splitRecord = take ? splitByFragmentId.get(take.clipId) : undefined;
    if (!splitRecord) {
        return region;
    }
    const audioSource = rebaseSplitAudioSourceSnapshot(region.audioSource, splitRecord.sourceClip, operation);
    return audioSource === region.audioSource ? region : { ...region, audioSource };
}

function rebaseSplitBaseGapTiles(
    tiles: readonly AudioSourceTile[] | undefined,
    splitByFragmentId: ReadonlyMap<string, SplitAudioInsertBasis>,
    operation: InsertTimeWindow
): readonly AudioSourceTile[] | undefined {
    if (tiles === undefined) {
        return undefined;
    }
    return tiles.map((tile) => {
        const splitRecord = splitByFragmentId.get(tile.clipId);
        if (!splitRecord) {
            return tile;
        }
        const audioSource = rebaseSplitAudioSourceSnapshot(tile.audioSource, splitRecord.sourceClip, operation);
        return audioSource === tile.audioSource ? tile : { ...tile, audioSource };
    });
}

/**
 * Re-anchor right-fragment take/comp audio snapshots to `atBeat + durationBeats`
 * with their media offset evaluated at `atBeat` on the pre-insert tempo map.
 */
export function rebaseInsertSplitTakeReKeyTransitions(
    transitions: readonly TakeReKeyLaneTransition[],
    splitAudioClips: readonly SplitAudioInsertBasis[],
    operation: InsertTimeWindow
): readonly TakeReKeyLaneTransition[] {
    if (transitions.length === 0) {
        return transitions;
    }
    const splitByFragmentId = new Map(splitAudioClips.map((record) => [record.fragmentClipId, record]));
    return transitions.map((transition) => {
        const takesAfter = transition.takesAfter.map((take) => {
            const splitRecord = splitByFragmentId.get(take.clipId);
            return splitRecord ? rebaseSplitTakePassOrigin(take, splitRecord, operation) : take;
        });
        const takeById = new Map(takesAfter.map((take) => [take.id, take]));
        const regionsAfter = transition.regionsAfter.map((region) =>
            rebaseSplitRegionAudioSource(region, takeById, splitByFragmentId, operation)
        );
        const baseGapAudioSourcesAfter = rebaseSplitBaseGapTiles(
            transition.baseGapAudioSourcesAfter,
            splitByFragmentId,
            operation
        );
        const nextTransition: TakeReKeyLaneTransition = {
            ...transition,
            takesAfter,
            regionsAfter,
        };
        if (baseGapAudioSourcesAfter !== undefined) {
            nextTransition.baseGapAudioSourcesAfter = baseGapAudioSourcesAfter;
        }
        return nextTransition;
    });
}
