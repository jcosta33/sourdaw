import { type Track } from '../models/Track';

export type SoloMode = 'sip' | 'pfl';

export type SoloLogicAction =
    { type: 'setGain'; trackId: string; gain: number } | { type: 'setMute'; trackId: string; muted: boolean };

export type ApplySoloLogicInput = {
    tracks: readonly Track[];
    soloMode: SoloMode;
    savedGains: ReadonlyMap<string, number>;
    liveStripTrackIds: ReadonlySet<string>;
};

export type ApplySoloLogicOutput = {
    actions: SoloLogicAction[];
    savedGains: ReadonlyMap<string, number>;
    /**
     * FX-8 — the tracks solo is silencing *because they are not being listened
     * to*, as opposed to the tracks the user muted by hand. `actions` cannot
     * carry that distinction: a `setMute` is `soloMuted || track.muted`, so the
     * two reasons arrive collapsed into one boolean.
     *
     * They must be told apart because they act at different points of the
     * channel strip. An individual mute is downstream of the pre-fader tap, so a
     * pre-fader (cue) send keeps feeding its bus — that is what "pre-fader"
     * means and the whole reason cue sends are wired that way. Solo-in-place is
     * not a mix state at all; it is "play me only this", so a gated track must
     * stop feeding *everything*, return buses included, or a solo still carries
     * the reverb tails of the material it was supposed to isolate.
     */
    soloGatedTrackIds: ReadonlySet<string>;
    /**
     * The kit pads whose notes solo withholds: gated pads whose kit folder is
     * not being listened to either. A gated pad outside this set must still
     * play, because the kit's effects for it leave through that folder.
     */
    withheldPadTrackIds: ReadonlySet<string>;
};

/**
 * The kit folder a track is a pad of. A folder only has a live strip when it
 * hosts pad outputs (`shouldCreateLiveTrackStrip`), so no device is read here.
 */
function findKitFolder(
    track: Track,
    allTracks: readonly Track[],
    liveStripTrackIds: ReadonlySet<string>
): Track | undefined {
    const parent = allTracks.find((candidate) => candidate.id === track.parentId);
    if (!parent || parent.kind !== 'folder' || parent.disabled || !liveStripTrackIds.has(parent.id)) {
        return undefined;
    }
    return parent;
}

function isRoutedToSoloedTrack(
    track: Track,
    allTracks: readonly Track[],
    liveStripTrackIds: ReadonlySet<string>,
    visited = new Set<string>()
): boolean {
    if (track.outputId === 'master') {
        return false;
    }
    if (visited.has(track.id)) {
        return false;
    }
    visited.add(track.id);
    const outputTrack = allTracks.find((candidate) => candidate.id === track.outputId);
    if (!outputTrack) {
        return false;
    }
    if (outputTrack.disabled) {
        return false;
    }
    if (outputTrack.soloed && liveStripTrackIds.has(outputTrack.id)) {
        return true;
    }
    return isRoutedToSoloedTrack(outputTrack, allTracks, liveStripTrackIds, visited);
}

/**
 * The strips a soloed strip is heard through: every output hop towards the
 * master from each engaging solo and, for a kit pad, from its kit folder, which
 * carries the pad's shared effects. The walk ends where the engines send audio
 * straight to the master instead (no such track, a disabled one, one without a
 * strip), and at a strip already collected, so a routing cycle terminates.
 */
function collectStripsPlayedThroughBySolos(
    tracks: readonly Track[],
    soloedTracks: readonly Track[],
    liveStripTrackIds: ReadonlySet<string>
): ReadonlySet<string> {
    const playedThrough = new Set<string>();
    for (const soloed of soloedTracks) {
        const kitFolder = findKitFolder(soloed, tracks, liveStripTrackIds);
        const firstHops = kitFolder ? [soloed.outputId, kitFolder.id] : [soloed.outputId];
        for (const firstHop of firstHops) {
            let outputId = firstHop;
            while (outputId !== '' && outputId !== 'master' && outputId !== 'hw_out' && !playedThrough.has(outputId)) {
                const outputTrack = tracks.find((candidate) => candidate.id === outputId);
                if (!outputTrack || outputTrack.disabled || !liveStripTrackIds.has(outputTrack.id)) {
                    break;
                }
                playedThrough.add(outputTrack.id);
                outputId = outputTrack.outputId;
            }
        }
    }
    return playedThrough;
}

function restoreSavedGain(trackId: string, savedGains: Map<string, number>, actions: SoloLogicAction[]): void {
    const savedGain = savedGains.get(trackId);
    if (savedGain !== undefined) {
        actions.push({ type: 'setGain', trackId, gain: savedGain });
        savedGains.delete(trackId);
    }
}

// Authoritative solo/mute planner for the live engine. The offline exporter does
// not re-derive this math: `stores/effectiveAudibility` projects this same plan
// into a per-track audibility read model that the export path consumes, so live
// monitoring and export agree on which tracks are audible (OE-4).
export function applySoloLogic({
    tracks,
    soloMode,
    savedGains,
    liveStripTrackIds,
}: ApplySoloLogicInput): ApplySoloLogicOutput {
    const nextSavedGains = new Map(savedGains);
    const actions: SoloLogicAction[] = [];
    const soloGatedTrackIds = new Set<string>();
    const withheldPadTrackIds = new Set<string>();
    const soloedTracks = tracks.filter(
        (track) => track.kind !== 'master' && !track.disabled && track.soloed && liveStripTrackIds.has(track.id)
    );
    const anySoloed = soloedTracks.length > 0;
    const playedThroughBySolos = collectStripsPlayedThroughBySolos(tracks, soloedTracks, liveStripTrackIds);

    for (const track of tracks) {
        if (!liveStripTrackIds.has(track.id) || track.kind === 'master') {
            continue;
        }

        // Only a strip this plan holds at unity keeps its fader gain saved.
        const heldAtUnity = soloMode === 'pfl' && track.soloed && !track.soloSafe && !track.disabled;
        if (!heldAtUnity) {
            restoreSavedGain(track.id, nextSavedGains, actions);
        }

        if (track.disabled) {
            actions.push({ type: 'setMute', trackId: track.id, muted: true });
            soloGatedTrackIds.add(track.id);
            continue;
        }

        if (!anySoloed) {
            actions.push({ type: 'setMute', trackId: track.id, muted: track.muted });
            continue;
        }

        const routedToSoloed = isRoutedToSoloedTrack(track, tracks, liveStripTrackIds);
        // A strip routed into a soloed one follows that rule below, even when
        // another solo also plays through it.
        const onlyPlayedThroughBySolo = !track.soloed && !routedToSoloed && playedThroughBySolos.has(track.id);

        // Solo-safe strips, and those only played through, stay open with only
        // the user's own mute in force.
        if (track.soloSafe || onlyPlayedThroughBySolo) {
            actions.push({ type: 'setMute', trackId: track.id, muted: track.muted });
            continue;
        }

        if (soloMode === 'pfl' && track.soloed) {
            if (!nextSavedGains.has(track.id)) {
                nextSavedGains.set(track.id, track.gain);
            }
            actions.push({ type: 'setGain', trackId: track.id, gain: 1.0 });
            actions.push({ type: 'setMute', trackId: track.id, muted: false });
        } else if (soloMode === 'pfl' && !track.soloed) {
            actions.push({ type: 'setMute', trackId: track.id, muted: !routedToSoloed });
        } else {
            const shouldMute = !track.soloed && !routedToSoloed;
            actions.push({ type: 'setMute', trackId: track.id, muted: shouldMute || track.muted });
        }

        // Disabled tracks returned above as gated regardless of solo; solo-safe
        // and only-played-through strips returned above; soloed strips are
        // audible; everything else that solo is silencing is gated.
        if (!track.soloed && !routedToSoloed) {
            soloGatedTrackIds.add(track.id);

            const kitFolder = findKitFolder(track, tracks, liveStripTrackIds);
            if (kitFolder && !kitFolder.soloed && !isRoutedToSoloedTrack(kitFolder, tracks, liveStripTrackIds)) {
                withheldPadTrackIds.add(track.id);
            }
        }
    }

    return { actions, savedGains: nextSavedGains, soloGatedTrackIds, withheldPadTrackIds };
}
