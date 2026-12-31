import { type Track } from '../models/Track';
import { type EffectiveAudibility } from '../stores/effectiveAudibility';
import { type SoloModeState } from '../stores/soloModeStore';
import { findActiveVcaTrack } from '../stores/vcaGroupStore';

import { readLiveAudibility } from './readLiveAudibility';

/** Why a strip is not heard. The first that applies names it. */
type SilentReason = 'muted' | 'vcaMuted' | 'notSoloed';

const NO_REASONS: ReadonlyMap<string, SilentReason> = new Map();

// Every mixer strip asks over the same track array, and the solo derivation is
// quadratic in tracks, so the last result is kept.
const reasonCache: {
    tracks: Track[] | null;
    soloMode: SoloModeState['soloMode'] | null;
    reasons: ReadonlyMap<string, SilentReason>;
} = {
    tracks: null,
    soloMode: null,
    reasons: NO_REASONS,
};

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

function deriveSilentReasons(tracks: Track[], soloMode: SoloModeState['soloMode']): ReadonlyMap<string, SilentReason> {
    // With no mute and no solo anywhere, every strip is heard.
    if (!tracks.some((track) => track.muted || track.soloed)) {
        return NO_REASONS;
    }

    const audibility = readLiveAudibility(tracks, soloMode);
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
 * the track array or the solo mode changes.
 */
export function readSilentReasons(
    tracks: Track[],
    soloMode: SoloModeState['soloMode']
): ReadonlyMap<string, SilentReason> {
    if (tracks !== reasonCache.tracks || soloMode !== reasonCache.soloMode) {
        reasonCache.tracks = tracks;
        reasonCache.soloMode = soloMode;
        reasonCache.reasons = deriveSilentReasons(tracks, soloMode);
    }
    return reasonCache.reasons;
}
