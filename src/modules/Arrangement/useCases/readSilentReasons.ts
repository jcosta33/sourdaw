import { getSendAutomationBusId } from '#/modules/Automation/useCases';
import { resolveLinkedLane } from '#/utils/automationLaneLink';

import { type Track } from '../models/Track';
import { type EffectiveAudibility } from '../stores/effectiveAudibility';
import { type SoloModeState } from '../stores/soloModeStore';
import { findActiveVcaTrack } from '../stores/vcaGroupStore';

import { readLiveAudibility } from './readLiveAudibility';

import type { AutomationLane } from '#/modules/Automation/stores';

/** Why a strip is not heard. The first that applies names it. */
type SilentReason = 'muted' | 'vcaMuted' | 'notSoloed';

const NO_REASONS: ReadonlyMap<string, SilentReason> = new Map();

// Every mixer strip asks over the same track array, and the solo derivation is
// quadratic in tracks, so the last result is kept.
const reasonCache: {
    tracks: Track[] | null;
    soloMode: SoloModeState['soloMode'] | null;
    lanes: readonly AutomationLane[] | null;
    reasons: ReadonlyMap<string, SilentReason>;
} = {
    tracks: null,
    soloMode: null,
    lanes: null,
    reasons: NO_REASONS,
};

/** Whether a send lane of the track can raise its send to a bus off zero. */
function createSendAutomationReader(lanes: readonly AutomationLane[]): (track: Track, busId: string) => boolean {
    const lanesById = new Map(lanes.map((lane) => [lane.id, lane]));
    function findLane(id: string): AutomationLane | undefined {
        return lanesById.get(id);
    }

    function rises(lane: AutomationLane): boolean {
        const link = resolveLinkedLane(lane.id, findLane);
        if (!link) {
            return false;
        }
        const points = findLane(link.sourceLaneId)?.points ?? [];
        return points.some((point) => point.value * link.scale > 0);
    }

    return (track, busId) => {
        if (track.automationMode === 'off') {
            return false;
        }
        const sendLanes = lanes.filter(
            (lane) => lane.trackId === track.id && getSendAutomationBusId(lane.parameterId) === busId
        );
        return sendLanes.some((lane) => lane.enabled !== false && rises(lane));
    };
}

function findSilentReason(track: Track, tracks: Track[], audibility: EffectiveAudibility): SilentReason | null {
    // Solo in PFL leaves a soloed strip audible though it is muted.
    if (audibility.audibleByTrackId.get(track.id) === true) {
        return null;
    }
    if (track.muted) {
        return 'muted';
    }
    if (findActiveVcaTrack(track.vcaGroupId, tracks)?.muted) {
        return 'vcaMuted';
    }
    // A send into what is soloed, or a kit's shared effects, is heard through a gate.
    const gated = audibility.soloGatedByTrackId.get(track.id) === true;
    if (gated && !audibility.heardWhileGatedTrackIds.has(track.id)) {
        return 'notSoloed';
    }
    return null;
}

function deriveSilentReasons(
    tracks: Track[],
    soloMode: SoloModeState['soloMode'],
    lanes: readonly AutomationLane[]
): ReadonlyMap<string, SilentReason> {
    // With no mute and no solo anywhere, every strip is heard.
    if (!tracks.some((track) => track.muted || track.soloed)) {
        return NO_REASONS;
    }

    const audibility = readLiveAudibility(tracks, soloMode, createSendAutomationReader(lanes));
    const reasons = new Map<string, SilentReason>();
    for (const track of tracks) {
        const reason = findSilentReason(track, tracks, audibility);
        if (reason !== null) {
            reasons.set(track.id, reason);
        }
    }
    return reasons;
}

/**
 * The tracks that are not heard, each with why. The same map comes back until
 * the track array, the solo mode or the automation lanes change.
 */
export function readSilentReasons(
    tracks: Track[],
    soloMode: SoloModeState['soloMode'],
    lanes: readonly AutomationLane[]
): ReadonlyMap<string, SilentReason> {
    if (tracks !== reasonCache.tracks || soloMode !== reasonCache.soloMode || lanes !== reasonCache.lanes) {
        reasonCache.tracks = tracks;
        reasonCache.soloMode = soloMode;
        reasonCache.lanes = lanes;
        reasonCache.reasons = deriveSilentReasons(tracks, soloMode, lanes);
    }
    return reasonCache.reasons;
}
