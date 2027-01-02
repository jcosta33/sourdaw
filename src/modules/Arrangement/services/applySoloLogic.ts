import { type Track } from '../models/Track';

export type SoloMode = 'sip' | 'pfl';

export type SoloLogicAction =
    { type: 'setGain'; trackId: string; gain: number } | { type: 'setMute'; trackId: string; muted: boolean };

export type ApplySoloLogicInput = {
    tracks: readonly Track[];
    soloMode: SoloMode;
    /** The strips an earlier plan held at unity, each still owed its fader gain. */
    unityHeldTrackIds: ReadonlySet<string>;
    liveStripTrackIds: ReadonlySet<string>;
    /** Live-strip folders that host the pad outputs of a kit. */
    padHostTrackIds?: ReadonlySet<string>;
    /** Active sidechain routes so soloing a destination keeps its key sources ungated. */
    sidechainRoutes?: readonly { sourceTrackId: string; targetTrackId: string }[];
};

export type SendAuditionFeederPlan = Readonly<{
    ungatedFeederTrackIds: ReadonlySet<string>;
    feederMutedByTrackId: ReadonlyMap<string, boolean>;
    directOutputMutedTrackIds: ReadonlySet<string>;
    allowedSendBusIdsByTrackId: ReadonlyMap<string, ReadonlySet<string>>;
}>;

export type ApplySoloLogicOutput = {
    actions: SoloLogicAction[];
    unityHeldTrackIds: ReadonlySet<string>;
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
    /**
     * The kit folders solo withholds: a pad host no solo listens to in its own
     * right. Every pad of such a kit is withheld except those bound to a pad
     * track that is not itself withheld, so an untracked pad cannot leak.
     */
    withheldPadHostTrackIds: ReadonlySet<string>;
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

/**
 * The kit folder a track is a pad of. A folder only has a live strip when it
 * hosts pad outputs (`shouldCreateLiveTrackStrip`), so no device is read here.
 */
export function findKitFolder(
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

/** Whether an engaged solo still plays this strip in its own right. */
function isListenedTo(
    track: Track,
    allTracks: readonly Track[],
    liveStripTrackIds: ReadonlySet<string>,
    activeVcaById: ReadonlyMap<string, Track>
): boolean {
    if (track.disabled) {
        return false;
    }
    const { effectivelySoloed } = resolveEffectiveTrackFlags(track, activeVcaById);
    if (effectivelySoloed || track.soloSafe) {
        return true;
    }
    return isRoutedToSoloedTrack(track, { allTracks, liveStripTrackIds, activeVcaById });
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

function releaseUnityHold(track: Track, unityHeldTrackIds: Set<string>, actions: SoloLogicAction[]): void {
    if (unityHeldTrackIds.delete(track.id)) {
        actions.push({ type: 'setGain', trackId: track.id, gain: track.gain });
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

function collectEligibleLiveStrips(
    tracks: readonly Track[],
    liveStripTrackIds: ReadonlySet<string>
): Map<string, Track> {
    const eligibleById = new Map<string, Track>();
    for (const track of tracks) {
        if (liveStripTrackIds.has(track.id) && track.kind !== 'master' && !track.disabled) {
            eligibleById.set(track.id, track);
        }
    }
    return eligibleById;
}

function addAdjacencyEdge(graph: Map<string, Set<string>>, fromId: string, toId: string): void {
    let neighbors = graph.get(fromId);
    if (!neighbors) {
        neighbors = new Set<string>();
        graph.set(fromId, neighbors);
    }
    neighbors.add(toId);
}

function buildReverseFeederGraph(
    eligibleById: ReadonlyMap<string, Track>,
    sidechainRoutes?: readonly { sourceTrackId: string; targetTrackId: string }[]
): Map<string, Set<string>> {
    const feedersByTargetId = new Map<string, Set<string>>();
    for (const track of eligibleById.values()) {
        if (track.outputId !== 'master' && eligibleById.has(track.outputId)) {
            addAdjacencyEdge(feedersByTargetId, track.outputId, track.id);
        }
        for (const send of track.sends) {
            if (eligibleById.has(send.busId)) {
                addAdjacencyEdge(feedersByTargetId, send.busId, track.id);
            }
        }
    }
    if (sidechainRoutes) {
        for (const route of sidechainRoutes) {
            if (eligibleById.has(route.sourceTrackId) && eligibleById.has(route.targetTrackId)) {
                addAdjacencyEdge(feedersByTargetId, route.targetTrackId, route.sourceTrackId);
            }
        }
    }
    return feedersByTargetId;
}

function buildForwardTargetGraph(eligibleById: ReadonlyMap<string, Track>): Map<string, Set<string>> {
    const targetsBySourceId = new Map<string, Set<string>>();
    for (const track of eligibleById.values()) {
        if (track.outputId !== 'master' && eligibleById.has(track.outputId)) {
            addAdjacencyEdge(targetsBySourceId, track.id, track.outputId);
        }
        for (const send of track.sends) {
            if (eligibleById.has(send.busId)) {
                addAdjacencyEdge(targetsBySourceId, track.id, send.busId);
            }
        }
    }
    return targetsBySourceId;
}

function traverseGraph(adjacency: ReadonlyMap<string, Set<string>>, seeds: readonly string[]): Set<string> {
    const visited = new Set<string>(seeds);
    const queue = [...seeds];
    for (const currentId of queue) {
        const neighbors = adjacency.get(currentId);
        if (!neighbors) {
            continue;
        }
        for (const nextId of neighbors) {
            if (!visited.has(nextId)) {
                visited.add(nextId);
                queue.push(nextId);
            }
        }
    }
    return visited;
}

function collectTracksReachingSoloed(
    eligibleById: ReadonlyMap<string, Track>,
    activeVcaById: ReadonlyMap<string, Track>,
    sidechainRoutes?: readonly { sourceTrackId: string; targetTrackId: string }[]
): Set<string> {
    const seeds: string[] = [];
    for (const track of eligibleById.values()) {
        if (resolveEffectiveTrackFlags(track, activeVcaById).effectivelySoloed) {
            seeds.push(track.id);
        }
    }
    return traverseGraph(buildReverseFeederGraph(eligibleById, sidechainRoutes), seeds);
}

function collectDirectForwardReachable(
    eligibleById: ReadonlyMap<string, Track>,
    tracks: readonly Track[],
    liveStripTrackIds: ReadonlySet<string>,
    activeVcaById: ReadonlyMap<string, Track>
): Set<string> {
    const seeds: string[] = [];
    const routingContext = { allTracks: tracks, liveStripTrackIds, activeVcaById };
    for (const track of eligibleById.values()) {
        const { effectivelySoloed } = resolveEffectiveTrackFlags(track, activeVcaById);
        const soloSafeSource = track.soloSafe && track.kind !== 'bus';
        if (effectivelySoloed || soloSafeSource || isRoutedToSoloedTrack(track, routingContext)) {
            seeds.push(track.id);
        }
    }
    return traverseGraph(buildForwardTargetGraph(eligibleById), seeds);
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
    playedThroughBySolos: ReadonlySet<string>;
    reachesSoloedIds: ReadonlySet<string>;
    directForwardReachableIds: ReadonlySet<string>;
    nextUnityHeldTrackIds: Set<string>;
    actions: SoloLogicAction[];
    soloGatedTrackIds: Set<string>;
    sendAudition: MutableSendAuditionPlan;
};

type SoloStripState = {
    effectivelyMuted: boolean;
    effectivelySoloed: boolean;
    routedToSoloed: boolean;
};

function handleSoloSafeUnSoloedBus(track: Track, effectivelyMuted: boolean, ctx: SoloTrackContext): void {
    ctx.actions.push({ type: 'setMute', trackId: track.id, muted: effectivelyMuted });
    if (track.kind !== 'bus') {
        return;
    }
    const routedToSoloed = isRoutedToSoloedTrack(track, {
        allTracks: ctx.allTracks,
        liveStripTrackIds: ctx.liveStripTrackIds,
        activeVcaById: ctx.activeVcaById,
    });
    if (!routedToSoloed && ctx.reachesSoloedIds.has(track.id) && !ctx.directForwardReachableIds.has(track.id)) {
        recordSendAuditionFeeder(ctx.sendAudition, track, effectivelyMuted, ctx.reachesSoloedIds);
    }
}

/** A strip a soloed track plays through stays open with only the user's or controlling VCA's mute. */
function onlyPlayedThroughBySolo(
    track: Track,
    { effectivelySoloed, routedToSoloed }: SoloStripState,
    ctx: SoloTrackContext
): boolean {
    return !effectivelySoloed && !routedToSoloed && ctx.playedThroughBySolos.has(track.id);
}

/** Whether the engaged solo and mode leave this strip muted. */
function planSoloMute(
    soloMode: SoloMode,
    { effectivelyMuted, effectivelySoloed, routedToSoloed }: SoloStripState
): boolean {
    if (soloMode === 'pfl' && effectivelySoloed) {
        return false;
    }
    if (soloMode === 'pfl' && !effectivelySoloed) {
        return !routedToSoloed;
    }
    const shouldMute = !effectivelySoloed && !routedToSoloed;
    return shouldMute || effectivelyMuted;
}

function planSingleTrackSolo(track: Track, ctx: SoloTrackContext): void {
    const { effectivelyMuted, effectivelySoloed } = resolveEffectiveTrackFlags(track, ctx.activeVcaById);

    if (track.disabled) {
        ctx.actions.push({ type: 'setMute', trackId: track.id, muted: true });
        ctx.soloGatedTrackIds.add(track.id);
        return;
    }

    if (!ctx.anySoloed) {
        ctx.actions.push({ type: 'setMute', trackId: track.id, muted: effectivelyMuted });
        return;
    }

    if (track.soloSafe && !effectivelySoloed) {
        handleSoloSafeUnSoloedBus(track, effectivelyMuted, ctx);
        return;
    }

    const routedToSoloed = isRoutedToSoloedTrack(track, {
        allTracks: ctx.allTracks,
        liveStripTrackIds: ctx.liveStripTrackIds,
        activeVcaById: ctx.activeVcaById,
    });
    const soloState: SoloStripState = { effectivelyMuted, effectivelySoloed, routedToSoloed };

    // A strip kept open only through a solo's path is not a send feeder: its
    // direct output is not muted by `sendAudition`, so recording it there
    // would gate it off.
    if (onlyPlayedThroughBySolo(track, soloState, ctx)) {
        ctx.actions.push({ type: 'setMute', trackId: track.id, muted: effectivelyMuted });
        return;
    }

    ctx.actions.push({
        type: 'setMute',
        trackId: track.id,
        muted: planSoloMute(ctx.soloMode, soloState),
    });

    // Disabled tracks returned above as gated regardless of solo; solo-safe
    // and soloed tracks returned above or are explicitly audible; everything
    // else that solo is silencing is gated while a solo is engaged.
    if (!effectivelySoloed && !routedToSoloed) {
        ctx.soloGatedTrackIds.add(track.id);
        recordSendAuditionFeeder(ctx.sendAudition, track, effectivelyMuted, ctx.reachesSoloedIds);
    }
}

function planSoloStrips(tracks: readonly Track[], ctx: SoloTrackContext): void {
    for (const track of tracks) {
        if (!ctx.liveStripTrackIds.has(track.id) || track.kind === 'master') {
            continue;
        }

        // PFL holds every effectively soloed strip at unity; releasing a hold
        // writes the fader's current gain, so a move made while held survives.
        const heldAtUnity =
            ctx.soloMode === 'pfl' &&
            resolveEffectiveTrackFlags(track, ctx.activeVcaById).effectivelySoloed &&
            !track.disabled;
        if (heldAtUnity) {
            ctx.nextUnityHeldTrackIds.add(track.id);
            ctx.actions.push({ type: 'setGain', trackId: track.id, gain: 1.0 });
        } else {
            releaseUnityHold(track, ctx.nextUnityHeldTrackIds, ctx.actions);
        }

        planSingleTrackSolo(track, ctx);
    }
}

function collectWithheldPadTrackIds(
    tracks: readonly Track[],
    liveStripTrackIds: ReadonlySet<string>,
    activeVcaById: ReadonlyMap<string, Track>,
    soloGatedTrackIds: ReadonlySet<string>
): Set<string> {
    const withheldPadTrackIds = new Set<string>();
    for (const track of tracks) {
        if (!liveStripTrackIds.has(track.id) || track.kind === 'master' || !soloGatedTrackIds.has(track.id)) {
            continue;
        }
        const kitFolder = findKitFolder(track, tracks, liveStripTrackIds);
        if (kitFolder && !isListenedTo(kitFolder, tracks, liveStripTrackIds, activeVcaById)) {
            withheldPadTrackIds.add(track.id);
        }
    }
    return withheldPadTrackIds;
}

function collectWithheldPadHostTrackIds(
    tracks: readonly Track[],
    liveStripTrackIds: ReadonlySet<string>,
    activeVcaById: ReadonlyMap<string, Track>,
    padHostTrackIds: ReadonlySet<string> | undefined
): Set<string> {
    const withheldPadHostTrackIds = new Set<string>();
    if (!padHostTrackIds) {
        return withheldPadHostTrackIds;
    }
    for (const track of tracks) {
        if (!padHostTrackIds.has(track.id) || !liveStripTrackIds.has(track.id)) {
            continue;
        }
        if (!isListenedTo(track, tracks, liveStripTrackIds, activeVcaById)) {
            withheldPadHostTrackIds.add(track.id);
        }
    }
    return withheldPadHostTrackIds;
}

// Authoritative solo/mute planner for the live engine. The offline exporter does
// not re-derive this math: `stores/effectiveAudibility` projects this same plan
// into a per-track audibility read model that the export path consumes, so live
// monitoring and export agree on which tracks are audible (OE-4).
export function applySoloLogic({
    tracks,
    soloMode,
    unityHeldTrackIds,
    liveStripTrackIds,
    padHostTrackIds,
    sidechainRoutes,
}: ApplySoloLogicInput): ApplySoloLogicOutput {
    const activeVcaById = buildActiveVcaById(tracks);
    const anySoloed = hasActiveSoloTrack(tracks, liveStripTrackIds, activeVcaById);
    let reachesSoloedIds = new Set<string>();
    let directForwardReachableIds = new Set<string>();
    if (anySoloed) {
        const eligibleById = collectEligibleLiveStrips(tracks, liveStripTrackIds);
        reachesSoloedIds = collectTracksReachingSoloed(eligibleById, activeVcaById, sidechainRoutes);
        directForwardReachableIds = collectDirectForwardReachable(
            eligibleById,
            tracks,
            liveStripTrackIds,
            activeVcaById
        );
    }

    const soloedTracks = tracks.filter(
        (track) =>
            track.kind !== 'master' &&
            !track.disabled &&
            liveStripTrackIds.has(track.id) &&
            resolveEffectiveTrackFlags(track, activeVcaById).effectivelySoloed
    );
    const playedThroughBySolos = collectStripsPlayedThroughBySolos(tracks, soloedTracks, liveStripTrackIds);

    const ctx: SoloTrackContext = {
        allTracks: tracks,
        liveStripTrackIds,
        activeVcaById,
        soloMode,
        anySoloed,
        playedThroughBySolos,
        reachesSoloedIds,
        directForwardReachableIds,
        nextUnityHeldTrackIds: new Set(unityHeldTrackIds),
        actions: [],
        soloGatedTrackIds: new Set<string>(),
        sendAudition: {
            ungatedFeederTrackIds: new Set<string>(),
            feederMutedByTrackId: new Map<string, boolean>(),
            directOutputMutedTrackIds: new Set<string>(),
            allowedSendBusIdsByTrackId: new Map<string, ReadonlySet<string>>(),
        },
    };

    planSoloStrips(tracks, ctx);

    let withheldPadTrackIds: Set<string>;
    let withheldPadHostTrackIds: Set<string>;
    if (anySoloed) {
        withheldPadTrackIds = collectWithheldPadTrackIds(
            tracks,
            liveStripTrackIds,
            activeVcaById,
            ctx.soloGatedTrackIds
        );
        withheldPadHostTrackIds = collectWithheldPadHostTrackIds(
            tracks,
            liveStripTrackIds,
            activeVcaById,
            padHostTrackIds
        );
    } else {
        withheldPadTrackIds = new Set<string>();
        withheldPadHostTrackIds = new Set<string>();
    }

    return {
        actions: ctx.actions,
        unityHeldTrackIds: ctx.nextUnityHeldTrackIds,
        soloGatedTrackIds: ctx.soloGatedTrackIds,
        withheldPadTrackIds,
        withheldPadHostTrackIds,
        sendAudition: ctx.sendAudition,
    };
}
