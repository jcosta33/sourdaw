import { type Track } from '#/modules/Arrangement/stores';

import { type WiredSidechainDetectorRoute } from './collectWiredSidechainDetectorRoutes';

/**
 * Where a strip's own post-fader output goes in the render being computed.
 *
 * `outside-render` is deliberately a third answer rather than a synonym for
 * either neighbour. A route that leaves the strips this render builds cannot be
 * proved silent, and the two errors are not symmetric: a false "contributes"
 * refuses a render the user could have had, while a false "does not contribute"
 * silently bakes a file missing a device whose output printed — the exact loss
 * this refusal exists to prevent. An unprovable route is therefore read as
 * printing.
 */
export type PrintOutputRoute =
    Readonly<{ kind: 'prints' }> | Readonly<{ kind: 'strip'; trackId: string }> | Readonly<{ kind: 'outside-render' }>;

export type ResolvePrintReachabilityInput = Readonly<{
    /** Every strip this render builds. */
    tracks: readonly Track[];
    /**
     * Whether this render honours a strip's own mute. Freeze and bounce honour
     * only a sidechain key source's, because a deliverable print force-unmutes
     * everything else; the mixdown honours every strip's.
     */
    honorMuted: (trackId: string) => boolean;
    /**
     * Whether this render wires a strip's sends at all. Freeze and bounce drop
     * the target's sends when the caller asks; every other strip keeps its own.
     */
    sendsRendered: (trackId: string) => boolean;
    /** Where a strip's post-fader output goes in this render. */
    resolveOutputRoute: (track: Track) => PrintOutputRoute;
    /** The detector routes this render wires; see `collectWiredSidechainDetectorRoutes`. */
    detectorRoutes: readonly WiredSidechainDetectorRoute[];
    /**
     * Whether a solo-in-place gate closes a strip's pre-fader tap. The gate sits
     * ahead of every tap, so such a strip is silent *and* forwards nothing
     * routed into it — that is what separates solo-in-place from mute. Freeze and
     * bounce apply no such gate; the mixdown does.
     */
    isSoloGated?: (trackId: string) => boolean;
    /**
     * Whether a strip's direct output is silenced (send/sidechain audition
     * feeder under solo) without closing its taps or sidechain key outputs.
     */
    isDirectOutputMuted?: (trackId: string) => boolean;
    /**
     * Effective mute predicate (defaults to `track.muted`). Mixdown supplies
     * track mute OR active canonical VCA mute so a VCA-muted strip's post-fader
     * output and post-fader sends do not count as contributing while its
     * pre-fader sends still do.
     */
    isMuted?: (track: Track) => boolean;
}>;

/**
 * Which strips of one render can reach what that render prints (#4376).
 *
 * A strip contributes when at least one route from its device-chain output
 * reaches the print while surviving every cut the render honours:
 *
 *   - its own post-fader output, through unmuted hops, to a strip this render
 *     prints, or along a route that leaves the strips this render builds (which
 *     cannot be proved silent, and so is read as printing);
 *   - a send it actually renders, into a strip that itself contributes. The two
 *     taps differ in where they sit relative to the mute node: a pre-fader tap
 *     survives the strip's own mute, while a post-fader send taps the post-mute
 *     output and is therefore live only while that output is;
 *   - its output feeding a detector whose compressor's printed output it
 *     changes. Live taps a key after the mute, so that feed dies with the key's
 *     own honoured mute.
 *
 * Every other route is cut by a mute this render honours, and only then does the
 * strip stop contributing. The direction of the error is deliberate: see
 * `PrintOutputRoute`.
 *
 * Routing is read as a graph and answered at its least fixpoint, because a chain
 * of hops is only reachable once the strips downstream of it are — while a cycle
 * that never reaches the print stays unreachable.
 */
function isTrackMuted(track: Track, isMuted?: (track: Track) => boolean): boolean {
    return isMuted ? isMuted(track) : track.muted;
}

function buildDetectorTargetsBySourceId(
    detectorRoutes: readonly WiredSidechainDetectorRoute[]
): Map<string, Array<{ targetTrackId: string; tap: 'pre-fader' | 'post-fader' }>> {
    const detectorTargetsBySourceId = new Map<
        string,
        Array<{ targetTrackId: string; tap: 'pre-fader' | 'post-fader' }>
    >();
    for (const route of detectorRoutes) {
        const targets = detectorTargetsBySourceId.get(route.sourceTrackId) ?? [];
        targets.push({ targetTrackId: route.targetTrackId, tap: route.tap });
        detectorTargetsBySourceId.set(route.sourceTrackId, targets);
    }
    return detectorTargetsBySourceId;
}

function collectTrackGateSets({
    tracks,
    honorMuted,
    isSoloGated,
    isDirectOutputMuted,
    isMuted,
}: Pick<
    ResolvePrintReachabilityInput,
    'tracks' | 'honorMuted' | 'isSoloGated' | 'isDirectOutputMuted' | 'isMuted'
>) {
    const tapClosed = new Set<string>();
    const silentOutput = new Set<string>();
    const directOutputMuted = new Set<string>();
    for (const track of tracks) {
        const soloGated = isSoloGated?.(track.id) ?? false;
        if (soloGated) {
            tapClosed.add(track.id);
        }
        if (soloGated || (honorMuted(track.id) && isTrackMuted(track, isMuted))) {
            silentOutput.add(track.id);
        }
        if (isDirectOutputMuted?.(track.id)) {
            directOutputMuted.add(track.id);
        }
    }
    return { tapClosed, silentOutput, directOutputMuted };
}

export function resolvePrintReachability({
    tracks,
    honorMuted,
    sendsRendered,
    resolveOutputRoute,
    detectorRoutes,
    isSoloGated,
    isDirectOutputMuted,
    isMuted,
}: ResolvePrintReachabilityInput): ReadonlySet<string> {
    const detectorTargetsBySourceId = buildDetectorTargetsBySourceId(detectorRoutes);
    const { tapClosed, silentOutput, directOutputMuted } = collectTrackGateSets({
        tracks,
        honorMuted,
        isSoloGated,
        isDirectOutputMuted,
        isMuted,
    });

    const reachesPrint = new Set<string>();

    const outputReachesPrint = (track: Track): boolean => {
        if (silentOutput.has(track.id) || directOutputMuted.has(track.id)) {
            return false;
        }
        const route = resolveOutputRoute(track);
        if (route.kind === 'strip') {
            return reachesPrint.has(route.trackId);
        }
        return true;
    };

    const aSendReachesPrint = (track: Track): boolean => {
        if (tapClosed.has(track.id) || !sendsRendered(track.id)) {
            return false;
        }
        // A post-fader send taps the strip's post-mute `outputNode`, so it is
        // live exactly while the strip's own output is — a track whose main
        // route dies downstream can still print through one.
        const postFaderTapLive = !silentOutput.has(track.id);
        for (const send of track.sends) {
            const tapSurvivesMute = send.preFader || postFaderTapLive;
            if (tapSurvivesMute && reachesPrint.has(send.busId)) {
                return true;
            }
        }
        return false;
    };

    const aDetectorReachesPrintedOutput = (track: Track): boolean => {
        if (tapClosed.has(track.id)) {
            return false;
        }
        const targets = detectorTargetsBySourceId.get(track.id);
        if (!targets) {
            return false;
        }
        for (const { targetTrackId, tap } of targets) {
            if (tap === 'post-fader' && silentOutput.has(track.id)) {
                continue;
            }
            if (reachesPrint.has(targetTrackId)) {
                return true;
            }
        }
        return false;
    };

    let grew = true;
    while (grew) {
        grew = false;
        for (const track of tracks) {
            if (reachesPrint.has(track.id)) {
                continue;
            }
            if (outputReachesPrint(track) || aSendReachesPrint(track) || aDetectorReachesPrintedOutput(track)) {
                reachesPrint.add(track.id);
                grew = true;
            }
        }
    }
    return reachesPrint;
}
