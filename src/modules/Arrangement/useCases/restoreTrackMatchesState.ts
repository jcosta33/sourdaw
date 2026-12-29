import { type AppAction } from '#/utils/handlerContract';

import { getHeldClips } from '../models/TrackAlternativeClips';
import { type Track } from '../stores/trackStore';

import { type DecodedRestoredTrackRows } from './decodeRestoredTrackRows';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];

export type RoutingState = {
    readonly outputId: string;
    readonly sends: readonly { readonly busId: string; readonly level: number; readonly preFader: boolean }[];
    readonly midiOutputTrackId?: string | null;
};

function collectLiveHeldClipIds(liveTracks: readonly Track[]): Set<string> {
    return new Set(liveTracks.flatMap((track) => getHeldClips(track).map((clip) => clip.id)));
}

// A clip id names one clip project-wide: MIDI data and satellites are keyed by
// it. Both sides count held clips, so the active alternative's stored copy,
// which a cross-track move leaves stale, never collides with the moved clip.
function reusesLiveHeldClipId(row: Track, liveHeldClipIds: ReadonlySet<string>): boolean {
    return getHeldClips(row).some((clip) => liveHeldClipIds.has(clip.id));
}

// The capture takes every automation lane of the track. A clip lane rides one
// of the row's held clips, or a clip no track holds any more: deleting an
// alternative drops its clips and leaves their lanes behind. A lane on a clip a
// live track holds, including one only the row's stale active copy still
// names, would retarget that clip's automation. The contract type names only
// the lane's identity, so a captured `clipId` is narrowed from the snapshot.
function lanesSpareLiveClips(
    payload: RestoreTrackPayload,
    ownClipIds: ReadonlySet<string>,
    liveHeldClipIds: ReadonlySet<string>
): boolean {
    return payload.automationLaneSnapshots.every(
        (lane) =>
            !('clipId' in lane) ||
            (typeof lane.clipId === 'string' && (ownClipIds.has(lane.clipId) || !liveHeldClipIds.has(lane.clipId)))
    );
}

export function hasExpectedRoutingState(current: RoutingState, expected: RoutingState): boolean {
    if (current.outputId !== expected.outputId || current.sends.length !== expected.sends.length) {
        return false;
    }
    // Pre-MIDI-routing patches omitted this field; such a patch constrains only
    // outputId and sends and leaves whatever MIDI route the track already had.
    if (
        Object.hasOwn(expected, 'midiOutputTrackId') &&
        (current.midiOutputTrackId ?? null) !== (expected.midiOutputTrackId ?? null)
    ) {
        return false;
    }
    const expectedBusIds = new Set(expected.sends.map((send) => send.busId));
    if (expectedBusIds.size !== expected.sends.length) {
        return false;
    }
    const currentByBus = new Map(current.sends.map((send) => [send.busId, send]));
    if (currentByBus.size !== current.sends.length) {
        return false;
    }
    return expected.sends.every((expectedSend) => {
        const send = currentByBus.get(expectedSend.busId);
        return send !== undefined && send.level === expectedSend.level && send.preFader === expectedSend.preFader;
    });
}

type RoutingPatch = RestoreTrackPayload['routingPatches'][number];
type VcaMemberPatch = NonNullable<RestoreTrackPayload['vcaMemberPatches']>[number];

/**
 * A sibling restore earlier in the batch may already have put the track back
 * on the routing this patch installs — a group formed from sequential singles
 * carries no sibling list to skip the patch. Accept either side.
 */
function routingPatchTargetMatches(current: RoutingState, patch: RoutingPatch): boolean {
    return hasExpectedRoutingState(current, patch.expected) || hasExpectedRoutingState(current, patch.replacement);
}

function vcaMemberPatchTargetMatches(currentVcaGroupId: string | null, patch: VcaMemberPatch): boolean {
    return currentVcaGroupId === patch.expectedVcaGroupId || currentVcaGroupId === patch.replacementVcaGroupId;
}

function vcaMemberPatchesMatch(options: {
    readonly payload: RestoreTrackPayload;
    readonly tracks: readonly Track[];
    readonly batchRestoreTrackIds: ReadonlySet<string>;
    readonly resolvePatchTargetVcaGroupId?: (trackId: string) => string | null | undefined;
}): boolean {
    const patches = options.payload.vcaMemberPatches;
    if (!patches || patches.length === 0) {
        return true;
    }
    return patches.every((patch) => {
        if (options.batchRestoreTrackIds.has(patch.trackId)) {
            return true;
        }
        if (options.resolvePatchTargetVcaGroupId) {
            const resolved = options.resolvePatchTargetVcaGroupId(patch.trackId);
            return resolved !== undefined && vcaMemberPatchTargetMatches(resolved, patch);
        }
        const current = options.tracks.find((track) => track.id === patch.trackId);
        if (current === undefined) {
            return false;
        }
        return vcaMemberPatchTargetMatches(current.vcaGroupId ?? null, patch);
    });
}

function isTrackPresent(trackId: string, tracks: readonly Track[], presentTrackIds?: ReadonlySet<string>): boolean {
    if (presentTrackIds) {
        return presentTrackIds.has(trackId);
    }
    return tracks.some((track) => track.id === trackId);
}

function buildLiveHeldClipIds(
    tracks: readonly Track[],
    occupiedClipIds?: ReadonlySet<string>,
    extraOccupiedClipIds?: ReadonlySet<string>
): Set<string> {
    const liveHeldClipIds = occupiedClipIds ? new Set(occupiedClipIds) : collectLiveHeldClipIds(tracks);
    if (extraOccupiedClipIds) {
        for (const clipId of extraOccupiedClipIds) {
            liveHeldClipIds.add(clipId);
        }
    }
    return liveHeldClipIds;
}

/** Validates track absence, clip/lane non-collision, and surviving-track routing preconditions. */
export function restoreTrackMatchesState(options: {
    readonly payload: RestoreTrackPayload;
    readonly restored: DecodedRestoredTrackRows;
    readonly tracks: readonly Track[];
    readonly presentTrackIds?: ReadonlySet<string>;
    readonly occupiedClipIds?: ReadonlySet<string>;
    readonly extraOccupiedClipIds?: ReadonlySet<string>;
    readonly resolvePatchTargetRouting?: (trackId: string) => RoutingState | undefined;
    readonly resolvePatchTargetVcaGroupId?: (trackId: string) => string | null | undefined;
}): boolean {
    const {
        payload,
        restored,
        tracks,
        presentTrackIds,
        occupiedClipIds,
        extraOccupiedClipIds,
        resolvePatchTargetRouting,
        resolvePatchTargetVcaGroupId,
    } = options;
    if (isTrackPresent(payload.trackId, tracks, presentTrackIds)) {
        return false;
    }
    const liveHeldClipIds = buildLiveHeldClipIds(tracks, occupiedClipIds, extraOccupiedClipIds);
    if (
        reusesLiveHeldClipId(restored.track, liveHeldClipIds) ||
        !lanesSpareLiveClips(payload, restored.ownClipIds, liveHeldClipIds)
    ) {
        return false;
    }
    const batchRestoreTrackIds = new Set(payload.batchRestoreTracks?.map((track) => track.trackId) ?? []);
    const routingMatches = payload.routingPatches.every((patch) => {
        if (batchRestoreTrackIds.has(patch.trackId)) {
            return true;
        }
        if (resolvePatchTargetRouting) {
            const resolved = resolvePatchTargetRouting(patch.trackId);
            return resolved !== undefined && routingPatchTargetMatches(resolved, patch);
        }
        const current = tracks.find((track) => track.id === patch.trackId);
        if (current === undefined) {
            return false;
        }
        return routingPatchTargetMatches(current, patch);
    });
    if (!routingMatches) {
        return false;
    }
    return vcaMemberPatchesMatch({
        payload,
        tracks,
        batchRestoreTrackIds,
        resolvePatchTargetVcaGroupId,
    });
}
