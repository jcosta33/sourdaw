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

function buildReverseFeederGraph(eligibleById: ReadonlyMap<string, Track>): Map<string, Set<string>> {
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
    return feedersByTargetId;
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

    const feedersByTargetId = buildReverseFeederGraph(eligibleById);
    const reachesSoloedIds = new Set<string>();
    const queue: string[] = [];
    for (const track of eligibleById.values()) {
        if (resolveEffectiveTrackFlags(track, activeVcaById).effectivelySoloed) {
            reachesSoloedIds.add(track.id);
            queue.push(track.id);
        }
    }

    for (const targetId of queue) {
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

type MutableSendAuditionPlan = {
    ungatedFeederTrackIds: Set<string>;
    feederMutedByTrackId: Map<string, boolean>;
    directOutputMutedTrackIds: Set<string>;
    allowedSendBusIdsByTrackId: Map<string, ReadonlySet<string>>;
};

function recordSendAuditionFeeder(
    plan: MutableSendAuditionPlan,
    track: Track,
    effectivelyMuted: boolean,
    reachesSoloedIds: ReadonlySet<string>
): void {
    if (!reachesSoloedIds.has(track.id)) {
        return;
    }
    plan.ungatedFeederTrackIds.add(track.id);
    plan.feederMutedByTrackId.set(track.id, effectivelyMuted);
    if (!reachesSoloedIds.has(track.outputId)) {
        plan.directOutputMutedTrackIds.add(track.id);
    }
    plan.allowedSendBusIdsByTrackId.set(track.id, reachesSoloedIds);
}

type SoloTrackContext = {
    allTracks: readonly Track[];
    liveStripTrackIds: ReadonlySet<string>;
    activeVcaById: ReadonlyMap<string, Track>;
    soloMode: SoloMode;
    anySoloed: boolean;
    reachesSoloedIds: ReadonlySet<string>;
    nextSavedGains: Map<string, number>;
    actions: SoloLogicAction[];
    soloGatedTrackIds: Set<string>;
    sendAudition: MutableSendAuditionPlan;
};

function planSingleTrackSolo(track: Track, ctx: SoloTrackContext): void {
    const { effectivelyMuted, effectivelySoloed } = resolveEffectiveTrackFlags(track, ctx.activeVcaById);

    if (track.disabled) {
        restoreSavedGain(track.id, ctx.soloMode, ctx.nextSavedGains, ctx.actions);
        ctx.actions.push({ type: 'setMute', trackId: track.id, muted: true });
        ctx.soloGatedTrackIds.add(track.id);
        return;
    }

    if (!ctx.anySoloed) {
        restoreSavedGain(track.id, ctx.soloMode, ctx.nextSavedGains, ctx.actions);
        ctx.actions.push({ type: 'setMute', trackId: track.id, muted: effectivelyMuted });
        return;
    }

    if (track.soloSafe) {
        ctx.actions.push({ type: 'setMute', trackId: track.id, muted: effectivelyMuted });
        return;
    }

    const routedToSoloed = isRoutedToSoloedTrack(track, {
        allTracks: ctx.allTracks,
        liveStripTrackIds: ctx.liveStripTrackIds,
        activeVcaById: ctx.activeVcaById,
    });

    if (ctx.soloMode === 'pfl' && effectivelySoloed) {
        if (!ctx.nextSavedGains.has(track.id)) {
            ctx.nextSavedGains.set(track.id, track.gain);
        }
        ctx.actions.push({ type: 'setGain', trackId: track.id, gain: 1.0 });
        ctx.actions.push({ type: 'setMute', trackId: track.id, muted: false });
    } else if (ctx.soloMode === 'pfl' && !effectivelySoloed) {
        restoreSavedGain(track.id, ctx.soloMode, ctx.nextSavedGains, ctx.actions);
        ctx.actions.push({ type: 'setMute', trackId: track.id, muted: !routedToSoloed });
    } else {
        const shouldMute = !effectivelySoloed && !routedToSoloed;
        ctx.actions.push({ type: 'setMute', trackId: track.id, muted: shouldMute || effectivelyMuted });
    }

    // Disabled tracks returned above as gated regardless of solo; solo-safe
    // and soloed tracks returned above or are explicitly audible; everything
    // else that solo is silencing is gated while a solo is engaged.
    if (!effectivelySoloed && !routedToSoloed) {
        ctx.soloGatedTrackIds.add(track.id);
        recordSendAuditionFeeder(ctx.sendAudition, track, effectivelyMuted, ctx.reachesSoloedIds);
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
    const activeVcaById = buildActiveVcaById(tracks);
    const anySoloed = hasActiveSoloTrack(tracks, liveStripTrackIds, activeVcaById);
    let reachesSoloedIds = new Set<string>();
    if (anySoloed) {
        reachesSoloedIds = collectTracksReachingSoloed(tracks, liveStripTrackIds, activeVcaById);
    }

    const ctx: SoloTrackContext = {
        allTracks: tracks,
        liveStripTrackIds,
        activeVcaById,
        soloMode,
        anySoloed,
        reachesSoloedIds,
        nextSavedGains: new Map(savedGains),
        actions: [],
        soloGatedTrackIds: new Set<string>(),
        sendAudition: {
            ungatedFeederTrackIds: new Set<string>(),
            feederMutedByTrackId: new Map<string, boolean>(),
            directOutputMutedTrackIds: new Set<string>(),
            allowedSendBusIdsByTrackId: new Map<string, ReadonlySet<string>>(),
        },
    };

    for (const track of tracks) {
        if (!liveStripTrackIds.has(track.id) || track.kind === 'master') {
            continue;
        }
        planSingleTrackSolo(track, ctx);
    }

    return {
        actions: ctx.actions,
        savedGains: ctx.nextSavedGains,
        soloGatedTrackIds: ctx.soloGatedTrackIds,
        sendAudition: ctx.sendAudition,
    };
}
