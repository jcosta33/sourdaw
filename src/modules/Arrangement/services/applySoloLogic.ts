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

export type SendAuditionFeederPlan = Readonly<{
    ungatedFeederTrackIds: ReadonlySet<string>;
    feederMutedByTrackId: ReadonlyMap<string, boolean>;
    directOutputMutedTrackIds: ReadonlySet<string>;
    allowedSendBusIdsByTrackId: ReadonlyMap<string, ReadonlySet<string>>;
}>;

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
     * Live browser monitoring overlay (#8783): keeps upstream send feeders
     * ungated while silencing their direct outputs and sends leaving the
     * solo-feeder subgraph. Kept separate from `actions` / `soloGatedTrackIds`
     * so `deriveEffectiveAudibility` (offline render, native, tail detection)
     * never leaks dry audio.
     */
    sendAudition: SendAuditionFeederPlan;
};

function buildActiveVcaById(tracks: readonly Track[]): Map<string, Track> {
    const activeVcaById = new Map<string, Track>();
    for (const track of tracks) {
        if (track.kind === 'vca' && !track.disabled) {
            activeVcaById.set(track.id, track);
        }
    }
    return activeVcaById;
}

function getControllingVca(track: Track, activeVcaById: ReadonlyMap<string, Track>): Track | undefined {
    if (track.kind === 'vca' || !track.vcaGroupId) {
        return undefined;
    }
    return activeVcaById.get(track.vcaGroupId);
}

type RoutingSoloContext = {
    allTracks: readonly Track[];
    liveStripTrackIds: ReadonlySet<string>;
    activeVcaById: ReadonlyMap<string, Track>;
};

function isRoutedToSoloedTrack(track: Track, context: RoutingSoloContext, visited = new Set<string>()): boolean {
    if (track.outputId === 'master' || visited.has(track.id)) {
        return false;
    }
    visited.add(track.id);
    const outputTrack = context.allTracks.find((candidate) => candidate.id === track.outputId);
    if (!outputTrack || outputTrack.disabled) {
        return false;
    }
    const outputSoloed = outputTrack.soloed || getControllingVca(outputTrack, context.activeVcaById)?.soloed === true;
    if (outputSoloed && context.liveStripTrackIds.has(outputTrack.id)) {
        return true;
    }
    return isRoutedToSoloedTrack(outputTrack, context, visited);
}

function restoreSavedGain(
    trackId: string,
    soloMode: SoloMode,
    savedGains: Map<string, number>,
    actions: SoloLogicAction[]
): void {
    if (soloMode === 'pfl' && savedGains.has(trackId)) {
        const savedGain = savedGains.get(trackId);
        if (savedGain !== undefined) {
            actions.push({ type: 'setGain', trackId, gain: savedGain });
        }
        savedGains.delete(trackId);
    }
}

function resolveEffectiveTrackFlags(
    track: Track,
    activeVcaById: ReadonlyMap<string, Track>
): { effectivelyMuted: boolean; effectivelySoloed: boolean } {
    const controllingVca = getControllingVca(track, activeVcaById);
    return {
        effectivelyMuted: track.muted || controllingVca?.muted === true,
        effectivelySoloed: track.soloed || controllingVca?.soloed === true,
    };
}

export function hasActiveSoloTrack(
    tracks: readonly Track[],
    liveStripTrackIds: ReadonlySet<string>,
    activeVcaById: ReadonlyMap<string, Track> = buildActiveVcaById(tracks)
): boolean {
    return tracks.some(
        (track) =>
            track.kind !== 'master' &&
            !track.disabled &&
            liveStripTrackIds.has(track.id) &&
            (track.soloed || getControllingVca(track, activeVcaById)?.soloed === true)
    );
}

function collectTracksReachingSoloed(
    tracks: readonly Track[],
    liveStripTrackIds: ReadonlySet<string>,
    activeVcaById: ReadonlyMap<string, Track>
): Set<string> {
    const eligibleById = new Map<string, Track>();
    for (const track of tracks) {
        if (liveStripTrackIds.has(track.id) && track.kind !== 'master' && !track.disabled) {
            eligibleById.set(track.id, track);
        }
    }

    const feedersByTargetId = new Map<string, Set<string>>();
    function addReverseEdge(targetId: string, sourceId: string): void {
        if (!eligibleById.has(targetId)) {
            return;
        }
        let feeders = feedersByTargetId.get(targetId);
        if (!feeders) {
            feeders = new Set<string>();
            feedersByTargetId.set(targetId, feeders);
        }
        feeders.add(sourceId);
    }

    for (const track of eligibleById.values()) {
        if (track.outputId !== 'master') {
            addReverseEdge(track.outputId, track.id);
        }
        for (const send of track.sends) {
            addReverseEdge(send.busId, track.id);
        }
    }

    const reachesSoloedIds = new Set<string>();
    const queue: string[] = [];
    for (const track of eligibleById.values()) {
        if (resolveEffectiveTrackFlags(track, activeVcaById).effectivelySoloed) {
            reachesSoloedIds.add(track.id);
            queue.push(track.id);
        }
    }

    for (let index = 0; index < queue.length; index++) {
        const targetId = queue[index]!;
        const feeders = feedersByTargetId.get(targetId);
        if (!feeders) {
            continue;
        }
        for (const feederId of feeders) {
            if (!reachesSoloedIds.has(feederId)) {
                reachesSoloedIds.add(feederId);
                queue.push(feederId);
            }
        }
    }

    return reachesSoloedIds;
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
    const ungatedFeederTrackIds = new Set<string>();
    const feederMutedByTrackId = new Map<string, boolean>();
    const directOutputMutedTrackIds = new Set<string>();
    const allowedSendBusIdsByTrackId = new Map<string, ReadonlySet<string>>();
    const activeVcaById = buildActiveVcaById(tracks);
    const anySoloed = hasActiveSoloTrack(tracks, liveStripTrackIds, activeVcaById);
    const reachesSoloedIds = anySoloed
        ? collectTracksReachingSoloed(tracks, liveStripTrackIds, activeVcaById)
        : new Set<string>();

    for (const track of tracks) {
        if (!liveStripTrackIds.has(track.id) || track.kind === 'master') {
            continue;
        }

        const { effectivelyMuted, effectivelySoloed } = resolveEffectiveTrackFlags(track, activeVcaById);

        if (track.disabled) {
            restoreSavedGain(track.id, soloMode, nextSavedGains, actions);
            actions.push({ type: 'setMute', trackId: track.id, muted: true });
            soloGatedTrackIds.add(track.id);
            continue;
        }

        if (!anySoloed) {
            restoreSavedGain(track.id, soloMode, nextSavedGains, actions);
            actions.push({ type: 'setMute', trackId: track.id, muted: effectivelyMuted });
            continue;
        }

        if (track.soloSafe) {
            actions.push({ type: 'setMute', trackId: track.id, muted: effectivelyMuted });
            continue;
        }

        const routedToSoloed = isRoutedToSoloedTrack(track, { allTracks: tracks, liveStripTrackIds, activeVcaById });

        if (soloMode === 'pfl' && effectivelySoloed) {
            if (!nextSavedGains.has(track.id)) {
                nextSavedGains.set(track.id, track.gain);
            }
            actions.push({ type: 'setGain', trackId: track.id, gain: 1.0 });
            actions.push({ type: 'setMute', trackId: track.id, muted: false });
        } else if (soloMode === 'pfl' && !effectivelySoloed) {
            restoreSavedGain(track.id, soloMode, nextSavedGains, actions);
            actions.push({ type: 'setMute', trackId: track.id, muted: !routedToSoloed });
        } else {
            const shouldMute = !effectivelySoloed && !routedToSoloed;
            actions.push({ type: 'setMute', trackId: track.id, muted: shouldMute || effectivelyMuted });
        }

        // Disabled tracks returned above as gated regardless of solo; solo-safe
        // and soloed tracks returned above or are explicitly audible; everything
        // else that solo is silencing is gated while a solo is engaged.
        if (!effectivelySoloed && !routedToSoloed) {
            soloGatedTrackIds.add(track.id);
            if (reachesSoloedIds.has(track.id)) {
                ungatedFeederTrackIds.add(track.id);
                feederMutedByTrackId.set(track.id, effectivelyMuted);
                if (!reachesSoloedIds.has(track.outputId)) {
                    directOutputMutedTrackIds.add(track.id);
                }
                allowedSendBusIdsByTrackId.set(track.id, reachesSoloedIds);
            }
        }
    }

    return {
        actions,
        savedGains: nextSavedGains,
        soloGatedTrackIds,
        sendAudition: {
            ungatedFeederTrackIds,
            feederMutedByTrackId,
            directOutputMutedTrackIds,
            allowedSendBusIdsByTrackId,
        },
    };
}
