import { getSendAutomationBusId } from '#/modules/Automation/useCases';
import { automationCurveCoversNoSpan } from '#/utils/automationCurveCoversNoSpan';
import { getDeviceAutomationParameterId, resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';
import { resolveLinkedLane } from '#/utils/automationLaneLink';

import { deviceAcceptsAutomationParameter } from './deviceAcceptsAutomationParameter';

import type { automationStore } from '#/modules/Automation/stores';
import type { automationState } from './automationState';

type SchedulerAutomationLane = NonNullable<typeof automationStore.value>['lanes'][number];

/**
 * Which export merge group a track-level lane competes under — the group key
 * `scheduleTrackAutomation` collects that lane's compiled stream into, so the
 * pre-pass sees exactly the siblings the export's merge sees.
 *
 * The export collects device-parameter streams under the *resolved* target,
 * `${deviceId}::${parameterId}`: `resolveDeviceAutomationTargetIndex` lands the
 * canonical `device-id:param` spelling and the legacy `device-type:param`
 * spelling of one target on the same device, so both compile into one merge
 * group offline. Keying live by the raw string would split them, and a
 * single-point duplicate spelled the legacy way would stand beside a material
 * sibling spelled the canonical way with neither suppressing the other — the
 * held duplicate drives flat over the sibling's ramp. So a lane whose
 * parameter resolves to a device (the same resolution the tick's write path
 * runs) groups by `${deviceId}::${paramId}`.
 *
 * The strip families have no device target: the export groups gain, pan and
 * each send pot per track+parameter (`track:${trackId}::${parameterId}`),
 * which the raw key already is, so they keep it — gain/pan/send are decided
 * before device resolution here exactly as the tick decides them before its
 * own device branch. A device spelling that resolves to no target (absent or
 * ambiguous owner) never writes from the tick path either, so it stays on the
 * raw key. A linked lane competes under its own target — the group its stream
 * is compiled under, since a follower's values come from the resolved source
 * but the target stays the follower's — while its material is read through
 * {@link resolveLinkedLane}, the same link walk the export runs before it
 * compiles the source's points into that group.
 */
function resolveTrackLaneGroupKey(lane: SchedulerAutomationLane, tracks: typeof automationState.trackIndex): string {
    const rawKey = `${lane.trackId}::${lane.parameterId}`;
    if (
        lane.parameterId === 'gain' ||
        lane.parameterId === 'pan' ||
        getSendAutomationBusId(lane.parameterId) !== null
    ) {
        return rawKey;
    }
    const track = tracks.get(lane.trackId);
    if (!track) {
        return rawKey;
    }
    const deviceIndex = resolveDeviceAutomationTargetIndex(
        lane.parameterId,
        track.devices,
        deviceAcceptsAutomationParameter
    );
    const paramId = deviceIndex >= 0 ? getDeviceAutomationParameterId(lane.parameterId) : null;
    const device = track.devices[deviceIndex];
    if (!device || !paramId) {
        return rawKey;
    }
    return `${device.id}::${paramId}`;
}

/**
 * Which track-level lanes must stand down this tick because a sibling with
 * material drives the same parameter (#4928).
 *
 * Two track-level lanes reach one parameter only through a CRDT collab merge
 * or legacy/preset data — the add-lane action folds track-level duplicates —
 * and when the later one carries a single point, every export family drops it:
 * through `mergeAutomationSegmentStreams`/`mergeAutomationEventStreams` its
 * compiled stream is a lone zero-length terminator covering no span, so it
 * contributes nothing and the material lane's curve is what plays. Live's
 * per-tick apply had no scope concept for equal-scope track lanes and played
 * the later lane flat instead. This resolves the duplicates the way the merge
 * does: a track-level lane whose curve covers no span yields to an enabled
 * sibling on the same (track, parameter) whose curve has material.
 *
 * The gates mirror the export's own lane admission (`scheduleTrackAutomation`):
 * a clip-scoped lane is the more specific scope and keeps its #4736 law; a
 * disabled lane is not in the export's collection at all, so it neither
 * suppresses nor stands down; and material is read off the resolved link
 * source's points, which is what both sides compile. Siblings are matched the
 * way the export merges its compiled streams — see
 * {@link resolveTrackLaneGroupKey}. With no material sibling the set is empty
 * and every lane applies as before — a lone single-point lane still drives, and
 * equal zero-span duplicates keep the merge's last-terminator-wins order.
 */
export function resolveZeroSpanDuplicateTrackLanes(
    lanes: readonly SchedulerAutomationLane[],
    tracks: typeof automationState.trackIndex
): Set<string> {
    const { noSpanLaneIdsByGroup, groupsWithMaterial } = collectLaneGroups(lanes, tracks);
    const suppressed = new Set<string>();
    for (const [groupKey, laneIds] of noSpanLaneIdsByGroup) {
        if (!groupsWithMaterial.has(groupKey)) {
            continue;
        }
        for (const laneId of laneIds) {
            suppressed.add(laneId);
        }
    }
    return suppressed;
}

function collectLaneGroups(lanes: readonly SchedulerAutomationLane[], tracks: typeof automationState.trackIndex) {
    const laneById = new Map<string, SchedulerAutomationLane>();
    for (const lane of lanes) {
        laneById.set(lane.id, lane);
    }
    const noSpanLaneIdsByGroup = new Map<string, string[]>();
    const groupsWithMaterial = new Set<string>();
    for (const lane of lanes) {
        if (lane.clipId !== undefined || lane.enabled === false) {
            continue;
        }
        const groupKey = resolveTrackLaneGroupKey(lane, tracks);
        const source = resolveLinkedLane(lane.id, (id) => laneById.get(id));
        const sourcePoints = source ? (laneById.get(source.sourceLaneId)?.points ?? []) : [];
        if (sourcePoints.length === 0) {
            continue;
        }
        if (automationCurveCoversNoSpan(sourcePoints)) {
            const groupIds = noSpanLaneIdsByGroup.get(groupKey);
            if (groupIds) {
                groupIds.push(lane.id);
            } else {
                noSpanLaneIdsByGroup.set(groupKey, [lane.id]);
            }
        } else {
            groupsWithMaterial.add(groupKey);
        }
    }
    return { noSpanLaneIdsByGroup, groupsWithMaterial };
}
