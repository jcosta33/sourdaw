import { type Track } from '../models/Track';
import {
    applySoloLogic,
    findKitFolder,
    hasActiveSoloTrack,
    type SendAuditionFeederPlan,
    type SoloMode,
} from '../services/applySoloLogic';

export type { SendAuditionFeederPlan, SoloMode };

/**
 * Effective-audibility read model (mute ∪ solo).
 *
 * OE-4 root cause: solo's audible consequence (muting the non-soloed tracks) was
 * applied only to the live engine nodes by `applySoloLogic`, and never projected
 * into the project-store state the offline exporter reads. A soloed mix therefore
 * exported every non-muted track — export diverged from what the engineer heard.
 *
 * This read model closes that store-vs-engine split WITHOUT duplicating the solo
 * math: it runs the one authoritative planner (`services/applySoloLogic`) and
 * projects its per-track `setMute` decisions into a `trackId → audible` map. The
 * live path keeps applying that planner's actions to the engine; the offline
 * mixdown consumes this projection to pick its source tracks. Both runtimes are
 * therefore driven by the same derivation — "export = what you hear".
 *
 * `audible` folds in both individual mute and solo-implied muting (mute ∪ solo),
 * honouring the solo mode (SIP / PFL), `soloSafe`, and solo-in-place
 * routing (soloing a bus keeps the tracks feeding it audible, and every strip
 * a soloed track plays through stays open).
 */

export type EffectiveAudibilityInput = {
    tracks: readonly Track[];
    soloMode: SoloMode;
    /**
     * Ids of the tracks that own a rendered strip in the target runtime (live
     * strips online, offline strips during export). Solo state on tracks outside
     * this set does not engage, mirroring the live path.
     */
    stripTrackIds: ReadonlySet<string>;
    /** The live-strip folders that host the pad outputs of a kit. */
    padHostTrackIds?: ReadonlySet<string>;
    /** Active sidechain routes so soloing a destination keeps its key sources ungated. */
    sidechainRoutes?: readonly { sourceTrackId: string; targetTrackId: string }[];
    /** Whether automation can raise a track's send that stands at zero. Only `heardWhileGatedTrackIds` asks. */
    canAutomationOpenSend?: (track: Track, busId: string) => boolean;
};

export type EffectiveAudibility = {
    anySoloed: boolean;
    /** trackId → is the track's content audible in the resulting mix. */
    audibleByTrackId: ReadonlyMap<string, boolean>;
    /**
     * FX-8 — trackId → is the track silenced by solo-in-place rather than by its
     * own mute button. Audibility alone collapses the two, and export needs them
     * apart: a track the user muted still feeds its pre-fader (cue) sends, while
     * a solo-gated track must feed nothing at all.
     */
    soloGatedByTrackId: ReadonlyMap<string, boolean>;
    /**
     * Tracks solo gates, yet some of whose sound can still reach the mix in live
     * monitoring: the send feeders of what is soloed that have something to play
     * and an open way in, and kit pads whose effects leave through their kit's
     * folder. For what a strip shows; an export reads `audibleByTrackId`, which
     * leaves their dry sound out.
     */
    heardWhileGatedTrackIds: ReadonlySet<string>;
    /** The kit pads whose notes solo withholds (the planner's rule). */
    withheldPadTrackIds: ReadonlySet<string>;
    /** The pad-host kit folders solo withholds (the planner's rule). */
    withheldPadHostTrackIds: ReadonlySet<string>;
    /** Live solo send-audition feeder plan. */
    sendAudition: SendAuditionFeederPlan;
};

export function hasActiveSolo({
    tracks,
    stripTrackIds,
}: {
    tracks: readonly Track[];
    stripTrackIds: ReadonlySet<string>;
}): boolean {
    return hasActiveSoloTrack(tracks, stripTrackIds);
}

type SoloPlan = ReturnType<typeof applySoloLogic>;

type HeardWhileGatedInput = {
    tracks: readonly Track[];
    stripTrackIds: ReadonlySet<string>;
    plan: SoloPlan;
    audibleByTrackId: ReadonlyMap<string, boolean>;
    canAutomationOpenSend: EffectiveAudibilityInput['canAutomationOpenSend'];
};

type IsSendOpen = (track: Track, send: Track['sends'][number]) => boolean;

/** A frozen track plays its printed audio, which needs neither its notes nor its kit. */
function playsFrozenAudio(track: Track): boolean {
    return track.freezeState.status === 'frozen' && Boolean(track.freezeState.frozenBufferId);
}

function feeds(source: Track, target: Track, isSendOpen: IsSendOpen): boolean {
    if (source.outputId === target.id) {
        return true;
    }
    if (source.sends.some((send) => send.busId === target.id && isSendOpen(source, send))) {
        return true;
    }
    // A pad plays through its kit's effects wherever its own output goes.
    return target.kind === 'folder' && source.parentId === target.id;
}

/** The pads solo withholds, and every bus or kit folder that only such strips feed. */
function collectStripsWithNothingToPlay(
    strips: readonly Track[],
    withheldPadTrackIds: ReadonlySet<string>,
    isSendOpen: IsSendOpen
): ReadonlySet<string> {
    const withheld = strips.filter((track) => withheldPadTrackIds.has(track.id) && !playsFrozenAudio(track));
    const idle = new Set(withheld.map((track) => track.id));
    const conduits = strips.filter((track) => track.kind === 'bus' || track.kind === 'folder');

    let found = idle.size > 0;
    while (found) {
        found = false;
        for (const conduit of conduits) {
            const sources = strips.filter((source) => feeds(source, conduit, isSendOpen));
            const starved = sources.length > 0 && sources.every((source) => idle.has(source.id));
            if (starved && !idle.has(conduit.id)) {
                idle.add(conduit.id);
                found = true;
            }
        }
    }

    return idle;
}

/**
 * The send feeders with a way, through outputs and open sends, into what is
 * listened to. A feeder bus passes on only what has such a way out of it.
 */
function collectFeedersWithAWayIn(
    strips: readonly Track[],
    { ungatedFeederTrackIds, allowedSendBusIdsByTrackId }: SoloPlan['sendAudition'],
    isSendOpen: IsSendOpen
): ReadonlySet<string> {
    const feeders = strips.filter((track) => ungatedFeederTrackIds.has(track.id));
    const arriving = new Set<string>();

    let found = true;
    while (found) {
        found = false;
        for (const feeder of feeders) {
            const openSends = feeder.sends.filter((send) => isSendOpen(feeder, send));
            const targetIds = [feeder.outputId, ...openSends.map((send) => send.busId)];
            const allowed = allowedSendBusIdsByTrackId.get(feeder.id);
            const arrives = targetIds.some(
                (id) => allowed?.has(id) === true && (!ungatedFeederTrackIds.has(id) || arriving.has(id))
            );
            if (arrives && !arriving.has(feeder.id)) {
                arriving.add(feeder.id);
                found = true;
            }
        }
    }

    return arriving;
}

function collectHeardWhileGated({
    tracks,
    stripTrackIds,
    plan,
    audibleByTrackId,
    canAutomationOpenSend,
}: HeardWhileGatedInput): ReadonlySet<string> {
    const strips = tracks.filter((track) => stripTrackIds.has(track.id));
    function isSendOpen(track: Track, send: Track['sends'][number]): boolean {
        return send.level > 0 || canAutomationOpenSend?.(track, send.busId) === true;
    }
    const idle = collectStripsWithNothingToPlay(strips, plan.withheldPadTrackIds, isSendOpen);
    const feeders = [...collectFeedersWithAWayIn(strips, plan.sendAudition, isSendOpen)];
    const heard = new Set(feeders.filter((trackId) => !idle.has(trackId)));

    // A gated pad that still takes its notes plays into an open kit folder.
    for (const track of strips) {
        if (!plan.soloGatedTrackIds.has(track.id) || idle.has(track.id) || playsFrozenAudio(track)) {
            continue;
        }
        const kitFolder = findKitFolder(track, tracks, stripTrackIds);
        if (kitFolder && audibleByTrackId.get(kitFolder.id) === true) {
            heard.add(track.id);
        }
    }

    return heard;
}

export function deriveEffectiveAudibility({
    tracks,
    soloMode,
    stripTrackIds,
    padHostTrackIds,
    sidechainRoutes,
    canAutomationOpenSend,
}: EffectiveAudibilityInput): EffectiveAudibility {
    // A fresh, stateless plan: which strips PFL holds at unity is a live-only
    // concern, so audibility is derived from a plan with no carried hold. Each
    // eligible strip track receives exactly one `setMute`, whose negation is
    // that track's audibility.
    const plan = applySoloLogic({
        tracks,
        soloMode,
        unityHeldTrackIds: new Set(),
        liveStripTrackIds: stripTrackIds,
        padHostTrackIds,
        sidechainRoutes,
    });

    const audibleByTrackId = new Map<string, boolean>();
    const soloGatedByTrackId = new Map<string, boolean>();
    for (const action of plan.actions) {
        if (action.type === 'setMute') {
            audibleByTrackId.set(action.trackId, !action.muted);
            soloGatedByTrackId.set(action.trackId, plan.soloGatedTrackIds.has(action.trackId));
        }
    }

    return {
        anySoloed: hasActiveSolo({ tracks, stripTrackIds }),
        audibleByTrackId,
        soloGatedByTrackId,
        heardWhileGatedTrackIds: collectHeardWhileGated({
            tracks,
            stripTrackIds,
            plan,
            audibleByTrackId,
            canAutomationOpenSend,
        }),
        withheldPadTrackIds: plan.withheldPadTrackIds,
        withheldPadHostTrackIds: plan.withheldPadHostTrackIds,
        sendAudition: plan.sendAudition,
    };
}
