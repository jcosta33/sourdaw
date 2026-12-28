import { type MidiClipDataActionSnapshot } from '#/modules/MIDI/events';
import { isFrozenMidiTakeSource } from '#/modules/MIDI/stores';
import { getMidiStoreState, snapshotMidiClipData } from '#/modules/MIDI/useCases';
import { captureAudioSourceSnapshot, type AudioSourceSnapshot, type AudioSourceTile } from '#/utils/audioSourceTime';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { valuesEqual } from '#/utils/structuralEquality';

import { type CompRegion, type Take, type TakeLane } from '../../models/TakeLane';
import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip } from '../../models/Track';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { liveTempoTimeline } from '../liveTempoTimeline';

import { boundMidiTakeSourceAtDeletedSpan } from './boundMidiTakeSourceAtDeletedSpan';
import { captureTakeSource } from './captureTakeSource';
import { prepareMidiTakeSourceCapture } from './prepareMidiTakeSourceCapture';
import { relocateMidiTakeSource } from './relocateMidiTakeSource';
import { resolveCompingProgramme } from './resolveCompingProgramme';
import { resolveEffectiveCompRegions } from './resolveEffectiveCompRegions';
import { type TakeReKeyClipWindow, type TakeReKeyLaneTransition } from './takeReKeyTransition';

/** Clips from one collection: the active alternative or one inactive alternative. */
export type TakeReKeySourceClipCollection = {
    trackId: string;
    clips: readonly Clip[];
};

type CaptureTakeReKeyTransitionsInput = {
    /** Per-track clip fragment windows from `collectTakeReKeyWindows`; lanes on unlisted tracks are untouched. */
    windowsByTrackId: ReadonlyMap<string, readonly TakeReKeyClipWindow[]>;
    /** Exact source clips captured before the clip producer publishes. */
    sourceClips?: readonly Clip[];
    /**
     * Exact source clips grouped by the alternative collection each plays in.
     * Absent, all source clips on a track form one collection.
     */
    sourceClipCollections?: readonly TakeReKeySourceClipCollection[];
    /** Exact pre-partition rows from the same clip plan, when the caller already prepared them. */
    sourceMidiByClipId?: ReadonlyMap<string, MidiClipDataActionSnapshot>;
    lanes?: readonly TakeLane[];
    timeline?: TempoTimeline;
    /** Clip ids the same operation removes outright — their takes retire separately (#4520), never re-key. */
    removedClipIds: ReadonlySet<string>;
    deleteStartBeat: number;
    deleteEndBeat: number;
    /**
     * What the windows represent, and with it how regions on takes the windows
     * do not fragment behave. `delete-time` (default): the timeline compressed
     * around the span, so a stale-wide region's in-span body is gone and its
     * tail survives only where nothing rehomed under it. `clip-transform`
     * (#5048): the operation only split the clips the windows
     * name — nothing was deleted and nothing rehomed under an untouched clip,
     * so those regions ride both sides verbatim; trimming them at the span
     * would edit a comp the operation never touched.
     */
    operationKind?: 'delete-time' | 'clip-transform';
};

type MappedPiece = {
    startBeat: number;
    endBeat: number;
    targetClipId: string;
    preImageStartBeat: number;
    preImageEndBeat: number;
};

type BeatWindow = {
    sourceStartBeat: number;
    sourceEndBeat: number;
    targetStartBeat: number;
    targetEndBeat: number;
};

/** One fragment a take survives as, in the shape a comp region maps through. */
type TakeFragmentMap = BeatWindow & { takeId: string };

function mapBeatThroughWindow(beat: number, window: BeatWindow): number {
    if (beat === window.sourceStartBeat) {
        return window.targetStartBeat;
    }
    if (beat === window.sourceEndBeat) {
        return window.targetEndBeat;
    }
    if (window.sourceStartBeat === window.targetStartBeat) {
        return beat;
    }
    return Math.min(window.targetEndBeat, window.targetStartBeat + (beat - window.sourceStartBeat));
}

/**
 * The portion of [startBeat, endBeat) covered by the surviving windows of the
 * range's clip, mapped to the post-delete timeline. Window membership alone
 * settles survival: the routes cut their windows at the deleted span, so no
 * window straddles it, and a portion no window covers — deleted material, or
 * stale take geometry the clip never carried — is dropped rather than left to
 * overhang.
 */
function mapRangeThroughWindows(
    startBeat: number,
    endBeat: number,
    windows: readonly TakeReKeyClipWindow[]
): MappedPiece[] {
    const pieces: MappedPiece[] = [];
    for (const window of windows) {
        const overlapStart = Math.max(startBeat, window.sourceStartBeat);
        const overlapEnd = Math.min(endBeat, window.sourceEndBeat);
        if (overlapStart >= overlapEnd) {
            continue;
        }
        pieces.push({
            startBeat: mapBeatThroughWindow(overlapStart, window),
            endBeat: mapBeatThroughWindow(overlapEnd, window),
            targetClipId: window.targetClipId,
            preImageStartBeat: overlapStart,
            preImageEndBeat: overlapEnd,
        });
    }
    return pieces;
}

function areSameTakeGeometry(take: Take, piece: MappedPiece): boolean {
    return piece.targetClipId === take.clipId && piece.startBeat === take.startBeat && piece.endBeat === take.endBeat;
}

type LaneTakeMapping = {
    takesAfter: Take[];
    fragmentsBySourceTakeId: Map<string, TakeFragmentMap[]>;
    takesChanged: boolean;
};

function groupWindowsByClipId(windows: readonly TakeReKeyClipWindow[]): Map<string, TakeReKeyClipWindow[]> {
    const windowsByClipId = new Map<string, TakeReKeyClipWindow[]>();
    for (const window of windows) {
        const clipWindows = windowsByClipId.get(window.sourceClipId);
        if (clipWindows) {
            clipWindows.push(window);
        } else {
            windowsByClipId.set(window.sourceClipId, [window]);
        }
    }
    for (const clipWindows of windowsByClipId.values()) {
        clipWindows.sort((alpha, buffer) => alpha.sourceStartBeat - buffer.sourceStartBeat);
    }
    return windowsByClipId;
}

/**
 * One take's surviving pieces as fragment takes and the region-mapping view of
 * the same split. The leftmost fragment holding the take's own extent keeps the
 * take's id — the split convention — so regions naming it keep resolving. A
 * take mints at most one id: its clip contributes at most two windows (its own
 * surviving fragment and the re-keyed right one) and a window at most one
 * fragment, so the other fragment is the only mint, over a base id the source
 * take's id makes unique. Deriving it from the take id and the deleted span
 * keeps a replayed redo re-minting the same id, exactly like the clip
 * identities it replays. Uniqueness rests on take ids being unique — true for
 * every lane an app route mints, but not enforced by the store's sanitize: two
 * takes sharing an id on corrupt hydrated state would mint colliding fragment
 * ids here, an accepted divergence on state no route produces.
 */

function captureMidiTakeSource(
    take: Take,
    siblingTakes: readonly Take[],
    clip: Clip,
    input: CaptureTakeReKeyTransitionsInput
): Take {
    if (take.midiSource !== undefined) {
        if (!isFrozenMidiTakeSource(take.midiSource)) {
            throw new Error('MIDI take source is malformed');
        }
        return take;
    }
    const rows = input.sourceMidiByClipId?.get(clip.id);
    const state = rows === undefined ? getMidiStoreState() : null;
    const sourceRows = rows ?? (state ? snapshotMidiClipData(state, clip.id) : null);
    if (!sourceRows) {
        throw new Error('MIDI take source is unavailable');
    }
    const midiSource = prepareMidiTakeSourceCapture({
        clip,
        take,
        siblingTakes,
        rows: sourceRows,
        timeline: input.timeline ?? liveTempoTimeline,
    });
    if (!midiSource) {
        throw new Error('MIDI take source cannot be captured');
    }
    return { ...take, midiSource };
}

/**
 * One fragment a take survives as: the window the fragment sounds over, and
 * the take's own extent inside it when the take reaches that window.
 */
type FragmentPlan = {
    soundingPiece: MappedPiece;
    takePiece: MappedPiece | undefined;
};

function isRegionOverPiece(region: CompRegion, take: Take, piece: MappedPiece): boolean {
    return (
        region.takeId === take.id &&
        region.startBeat < piece.preImageEndBeat &&
        region.endBeat > piece.preImageStartBeat
    );
}

/**
 * Where each surviving piece of a take sounds. Live comp playback plays a MIDI
 * pass take over its whole clip, not its own extent, so a comp over the
 * take's lead-in or past its end sounds the take's rows. Each surviving window
 * of that clip the take reaches, or a comp of the take covers, becomes a
 * fragment that keeps those beats on the take. Any other take sounds only its
 * own pieces.
 */
function planTakeFragments(
    take: Take,
    lane: TakeLane,
    sourceClip: Clip | undefined,
    pieces: readonly MappedPiece[],
    takeWindows: readonly TakeReKeyClipWindow[]
): FragmentPlan[] {
    if (sourceClip?.type !== 'midi') {
        return pieces.map((piece) => ({ soundingPiece: piece, takePiece: piece }));
    }
    const effectiveRegions = resolveEffectiveCompRegions(lane, [sourceClip]);
    const plans: FragmentPlan[] = [];
    for (const soundingPiece of mapRangeThroughWindows(sourceClip.startBeat, sourceClip.endBeat, takeWindows)) {
        const takePiece = pieces.find(
            (piece) =>
                piece.targetClipId === soundingPiece.targetClipId &&
                piece.preImageStartBeat >= soundingPiece.preImageStartBeat &&
                piece.preImageEndBeat <= soundingPiece.preImageEndBeat
        );
        const isComped = effectiveRegions.some((region) => isRegionOverPiece(region, take, soundingPiece));
        if (takePiece || isComped) {
            plans.push({ soundingPiece, takePiece });
        }
    }
    return plans;
}

/** A plan keeps the take as it was when it is the take's only fragment and the take did not move. */
function isUnmovedTake(take: Take, plans: readonly FragmentPlan[]): boolean {
    const [plan] = plans;
    return plans.length === 1 && plan?.takePiece !== undefined && areSameTakeGeometry(take, plan.takePiece);
}

/** Only a clip the deleted span cuts holds rows the span removed; a clip it merely shifts keeps them all. */
function isCutByDeletedSpan(clip: Clip | undefined, input: CaptureTakeReKeyTransitionsInput): boolean {
    return (
        clip !== undefined &&
        (input.operationKind ?? 'delete-time') === 'delete-time' &&
        clip.startBeat < input.deleteEndBeat &&
        clip.endBeat > input.deleteStartBeat
    );
}

function boundFragmentSource(
    take: Take,
    piece: MappedPiece,
    clip: Clip | undefined,
    input: CaptureTakeReKeyTransitionsInput
): Take {
    if (take.midiSource === undefined || !isCutByDeletedSpan(clip, input)) {
        return take;
    }
    const bounded = boundMidiTakeSourceAtDeletedSpan(take.midiSource, {
        preImageStartBeat: piece.preImageStartBeat,
        preImageEndBeat: piece.preImageEndBeat,
        deleteStartBeat: input.deleteStartBeat,
        deleteEndBeat: input.deleteEndBeat,
    });
    if (!bounded) {
        throw new Error('MIDI take source cannot be bounded at the deleted span');
    }
    return { ...take, midiSource: bounded };
}

/** The fragment that keeps the take's id: the first holding the take's own extent, else the first. */
function keptFragmentIndex(plans: readonly FragmentPlan[]): number {
    return Math.max(
        0,
        plans.findIndex((plan) => plan.takePiece !== undefined)
    );
}

function buildTakeFragments(
    take: Take,
    plans: readonly FragmentPlan[],
    clip: Clip | undefined,
    input: CaptureTakeReKeyTransitionsInput
): { fragmentTakes: Take[]; fragments: TakeFragmentMap[] } {
    const { deleteStartBeat, deleteEndBeat } = input;
    const fragmentTakes: Take[] = [];
    const fragments: TakeFragmentMap[] = [];
    const keptIndex = keptFragmentIndex(plans);
    for (const [planIndex, { soundingPiece, takePiece }] of plans.entries()) {
        let fragmentTakeId = take.id;
        if (planIndex !== keptIndex) {
            // For a delete-time operation the span is the deleted range; for a
            // clip transform (#5048) it is the split beat on both sides. Either
            // way the fields are the operation's exact edges, so a replayed redo
            // re-mints the same id.
            fragmentTakeId = `${take.id}:time-delete-right:${deleteStartBeat}:${deleteEndBeat}`;
        }
        const extent = takePiece ?? soundingPiece;
        const fragmentTake: Take = {
            ...boundFragmentSource(take, soundingPiece, clip, input),
            id: fragmentTakeId,
            clipId: soundingPiece.targetClipId,
            startBeat: extent.startBeat,
            endBeat: extent.endBeat,
        };
        if (take.passOriginBeat !== undefined) {
            fragmentTake.passOriginBeat =
                take.passOriginBeat + soundingPiece.startBeat - soundingPiece.preImageStartBeat;
        }
        if (fragmentTake.midiSource !== undefined) {
            const moved = relocateMidiTakeSource(
                fragmentTake.midiSource,
                soundingPiece.preImageStartBeat,
                soundingPiece.startBeat
            );
            if (!moved) {
                throw new Error('MIDI take source cannot be re-keyed');
            }
            fragmentTake.midiSource = moved;
        }
        fragmentTakes.push(fragmentTake);
        fragments.push({
            takeId: fragmentTakeId,
            sourceStartBeat: soundingPiece.preImageStartBeat,
            sourceEndBeat: soundingPiece.preImageEndBeat,
            targetStartBeat: soundingPiece.startBeat,
            targetEndBeat: soundingPiece.endBeat,
        });
    }
    return { fragmentTakes, fragments };
}

function mapLaneTakes(
    lane: TakeLane,
    windowsByClipId: ReadonlyMap<string, TakeReKeyClipWindow[]>,
    input: CaptureTakeReKeyTransitionsInput
): LaneTakeMapping {
    const mapping: LaneTakeMapping = {
        takesAfter: [],
        fragmentsBySourceTakeId: new Map<string, TakeFragmentMap[]>(),
        takesChanged: false,
    };
    for (const take of lane.takes) {
        if (input.removedClipIds.has(take.clipId)) {
            // The retirement leg owns this take; the transition carries it
            // verbatim on both sides so the reconcile never moves it.
            mapping.takesAfter.push(take);
            continue;
        }
        const takeWindows = windowsByClipId.get(take.clipId);
        if (!takeWindows) {
            mapping.takesAfter.push(take);
            continue;
        }
        const sourceClip = input.sourceClips?.find((clip) => clip.id === take.clipId);
        let capturedTake: Take;
        if (sourceClip?.type === 'midi') {
            capturedTake = captureMidiTakeSource(take, lane.takes, sourceClip, input);
        } else {
            capturedTake = captureTakeSource(take, sourceClip, input.timeline ?? liveTempoTimeline);
        }
        const pieces = mapRangeThroughWindows(take.startBeat, take.endBeat, takeWindows);
        const plans = planTakeFragments(take, lane, sourceClip, pieces, takeWindows);
        if (isUnmovedTake(take, plans)) {
            const keptTake = boundFragmentSource(capturedTake, plans[0]!.soundingPiece, sourceClip, input);
            mapping.takesAfter.push(keptTake);
            mapping.takesChanged = mapping.takesChanged || !valuesEqual(keptTake, take);
            continue;
        }

        mapping.takesChanged = true;
        const { fragmentTakes, fragments } = buildTakeFragments(capturedTake, plans, sourceClip, input);
        mapping.takesAfter.push(...fragmentTakes);
        mapping.fragmentsBySourceTakeId.set(take.id, fragments);
    }
    return mapping;
}

/** One region, remapped through its take's fragments onto the fragment takes. */
function mapRegionThroughFragments(region: CompRegion, fragments: readonly TakeFragmentMap[]): CompRegion[] {
    const mapped: CompRegion[] = [];
    for (const fragment of fragments) {
        const overlapStart = Math.max(region.startBeat, fragment.sourceStartBeat);
        const overlapEnd = Math.min(region.endBeat, fragment.sourceEndBeat);
        if (overlapStart >= overlapEnd) {
            continue;
        }
        const delta = fragment.targetStartBeat - fragment.sourceStartBeat;
        const mappedRegion: CompRegion = {
            ...region,
            startBeat: mapBeatThroughWindow(overlapStart, fragment),
            endBeat: mapBeatThroughWindow(overlapEnd, fragment),
            takeId: fragment.takeId,
        };
        if (region.audioSource) {
            mappedRegion.audioSource = {
                ...region.audioSource,
                startBeat: region.audioSource.startBeat + delta,
                loopOriginBeat: region.audioSource.loopOriginBeat + delta,
                audioLoopPassOriginBeat: region.audioSource.audioLoopPassOriginBeat + delta,
            };
        }
        mapped.push(mappedRegion);
    }
    return mapped;
}

type LaneRegionMapping = {
    regionsBefore: CompRegion[];
    regionsAfter: CompRegion[];
    regionsChanged: boolean;
};

function mapLaneRegions(
    lane: TakeLane,
    takesById: ReadonlyMap<string, Take>,
    fragmentsBySourceTakeId: ReadonlyMap<string, TakeFragmentMap[]>,
    input: CaptureTakeReKeyTransitionsInput,
    rightSideUnmoved: boolean,
    audioSources: ReadonlyMap<CompRegion, AudioSourceSnapshot>
): LaneRegionMapping {
    const mapping: LaneRegionMapping = { regionsBefore: [], regionsAfter: [], regionsChanged: false };
    for (const region of lane.activeCompRegions) {
        const capturedSource = audioSources.get(region);
        const nextRegion = capturedSource ? { ...region, audioSource: capturedSource } : region;
        const take = takesById.get(region.takeId);
        if (take && input.removedClipIds.has(take.clipId)) {
            // The retirement leg owns this region's removal (#4520), so it
            // never reaches regionsAfter: carried there it would collide with
            // a survivor's remapped region on the freed span, and whichever
            // the lane held first would destroy the other (#4841). It still
            // rides regionsBefore — the lane genuinely held it — so the
            // restore leg can put it back once the survivor's region has moved
            // off the span (the retirement's own restore runs while the
            // survivor still occupies it and refuses the overlap). No
            // regionsChanged: a lane whose only change is this region belongs
            // to the retirement leg alone.
            mapping.regionsBefore.push(region);
            continue;
        }
        const fragments = take ? fragmentsBySourceTakeId.get(take.id) : undefined;
        if (!fragments) {
            // Clip-transform semantics: nothing was deleted and nothing rehomed
            // under an untouched clip, so its regions ride both sides verbatim —
            // the transform must not edit a comp it never touched.
            if (input.operationKind === 'clip-transform') {
                mapping.regionsBefore.push(region);
                mapping.regionsAfter.push(nextRegion);
                mapping.regionsChanged = mapping.regionsChanged || !valuesEqual(region, nextRegion);
                continue;
            }
            // The take's clip was untouched (or the region names a take the
            // lane does not hold, which only an unsanitized write can
            // produce), so the region rides the before side verbatim — the
            // lane genuinely held it, and the restore leg puts exactly it
            // back. The after side cannot carry it verbatim: a region wider
            // than its take is a shape the store tolerates, and its overhang
            // can reach into the deleted span, where it would overlap the
            // regions remapped onto the freed span — leaving the after side
            // unlawful for the plan's own validator. The after side keeps the
            // portion left of the span; the portion inside the span claims
            // deleted material and is gone on either route. The portion right
            // of the span survives verbatim only when no window on the track
            // shifted — the conservative proxy for nothing rehomed under it:
            // any shifted window drops the tail, whether or not the shift
            // reaches it.
            mapping.regionsBefore.push(region);
            // Two shapes are already correct on the after side and ride it
            // verbatim — the region object itself, recording no change and
            // emitting no no-op transition: a region ending at or left of
            // the span (its overhang never reaches deleted material), and a
            // region wholly right of the span on a track where nothing
            // shifted.
            if (
                region.endBeat <= input.deleteStartBeat ||
                (rightSideUnmoved && region.startBeat >= input.deleteEndBeat)
            ) {
                mapping.regionsAfter.push(region);
                continue;
            }
            mapping.regionsChanged = true;
            if (region.startBeat < input.deleteStartBeat) {
                mapping.regionsAfter.push({
                    ...nextRegion,
                    startBeat: region.startBeat,
                    endBeat: input.deleteStartBeat,
                    takeId: region.takeId,
                });
            }
            if (rightSideUnmoved && region.endBeat > input.deleteEndBeat) {
                // Partial tail: the span consumed the region's body, so the
                // surviving right portion is a fresh literal. It starts at
                // the span's right edge exactly — the verbatim guard above
                // already continued every region starting at or past it, so
                // region.startBeat < input.deleteEndBeat here.
                mapping.regionsAfter.push({
                    ...nextRegion,
                    startBeat: input.deleteEndBeat,
                    endBeat: region.endBeat,
                    takeId: region.takeId,
                });
            }
            continue;
        }
        const mapped = mapRegionThroughFragments(nextRegion, fragments);
        mapping.regionsBefore.push(region);
        if (mapped.length === 1 && valuesEqual(mapped[0], region)) {
            mapping.regionsAfter.push(region);
            continue;
        }
        mapping.regionsChanged = true;
        mapping.regionsAfter.push(...mapped);
    }
    return mapping;
}

/**
 * Read-only half of the take re-key: how one delete-time operation moves every
 * take and comp region on the tracks it rewrites, captured before any store
 * publishes (#4841).
 *
 * A take follows its clip's surviving windows: the deleted span's portion is
 * gone, the rest lands where the operation put the clip — re-keyed onto the
 * migration target when the clip survives under a fresh id, split into one
 * take per fragment when the clip splits (the left fragment keeps the take's
 * id, matching the split convention that the left half keeps the clip id),
 * shifted or trimmed in place when the clip keeps its id. `sourceOffsetBeats`
 * and a placed pass's `passAnchorSeconds` and `passDepthSeconds` ride along
 * untouched: the fragment clips carry the consumed head in their own offset
 * fields, so each fragment's media begins where its material does, and the
 * pass's depth and anchor, both media time, mean the same as before.
 * A take whose whole span the deletion consumed is dropped — its material is
 * no longer in the arrangement — and every capture rides the transition record
 * so undo puts it back.
 *
 * Comp regions map through their take's fragments, re-pointing at the fragment
 * take, so a region never keeps advancing the comp cursor over material its
 * take no longer covers. A region whose take's clip the operation removes
 * outright belongs to the paired retirement (#4520): it rides the before side
 * verbatim — so the restore leg can put it back — but never the after side,
 * where it would collide with a survivor's remapped region on the freed span.
 * A region whose take's clip was untouched rides the before side verbatim
 * too; the after side keeps the portion left of the deleted span, drops the
 * in-span portion (it claims deleted material) on either route, and keeps the
 * right-of-span portion verbatim only when no window on the track shifted —
 * the conservative proxy for nothing having been rehomed under it. Any
 * shifted window drops the tail, whether or not the shift reaches it: the
 * capture does not prove per tail that the shift stays clear, and a verbatim
 * tail could overhang rehomed material. The clamp exists because the store
 * tolerates a region wider than its take, so the overhang could otherwise
 * reach into the freed span and overlap the regions remapped onto it.
 * The derived sides keep the store's exactness law by
 * construction: the lane's regions start sorted and non-overlapping, each
 * region's fragments stay in window order, and the per-side deltas are uniform
 * (left material keeps its beats; everything right of the span shifts by the
 * same amount), so the mapped sides come out sorted, non-overlapping, and
 * naming only takes the same side holds.
 */
function captureRegionAudioSources(lane: TakeLane, input: CaptureTakeReKeyTransitionsInput) {
    const sources = new Map<CompRegion, AudioSourceSnapshot>();
    const clips = input.sourceClips?.filter((clip) => clip.trackId === lane.trackId) ?? [];
    if (clips.length === 0) {
        return sources;
    }
    const timeline = input.timeline ?? liveTempoTimeline;
    const resolved = resolveCompingProgramme(lane.trackId, clips, { lanes: [lane] }, timeline);
    const transformedIds = new Set(input.windowsByTrackId.get(lane.trackId)?.map((window) => window.sourceClipId));
    for (const region of lane.activeCompRegions) {
        if (region.audioSource) {
            continue;
        }
        const take = lane.takes.find((candidate) => candidate.id === region.takeId);
        if (!take || take.passAnchorSeconds !== undefined || !transformedIds.has(take.clipId)) {
            continue;
        }
        const fragment = resolved.find(
            (clip) =>
                clip.id === take.clipId &&
                clip.type === 'audio' &&
                clip.startBeat >= region.startBeat &&
                clip.endBeat <= region.endBeat
        );
        if (!fragment) {
            continue;
        }
        const loop = projectClipLoopExpansion({
            clipDurationBeats: fragment.endBeat - fragment.startBeat,
            configuredLoopLengthBeats: fragment.loopLength,
            loopEnabled: fragment.loopEnabled ?? false,
        });
        const snapshot = captureAudioSourceSnapshot(
            fragment,
            loop.loopLengthBeats,
            timeline.tempoAtBeat(fragment.startBeat)
        );
        if (snapshot) {
            sources.set(region, snapshot);
        }
    }
    return sources;
}

function sourceClipCollectionsForLane(
    input: CaptureTakeReKeyTransitionsInput,
    lane: TakeLane
): readonly (readonly Clip[])[] {
    const fallbackClips = input.sourceClips?.filter((clip) => clip.trackId === lane.trackId) ?? [];
    const laneCollections = input.sourceClipCollections?.filter((collection) => collection.trackId === lane.trackId);
    const providedCollections =
        laneCollections?.map((collection) => collection.clips).filter((clips) => clips.length > 0) ?? [];
    if (providedCollections.length > 0) {
        return providedCollections;
    }
    return fallbackClips.length > 0 ? [fallbackClips] : [];
}

type BaseGapCaptureContext = {
    lane: TakeLane;
    transformed: ReadonlySet<string>;
    tiles: AudioSourceTile[];
    timeline: TempoTimeline;
};

function captureCollectionBaseGapSources(
    { lane, transformed, tiles, timeline }: BaseGapCaptureContext,
    collectionClips: readonly Clip[]
): void {
    const effectiveRegions = resolveEffectiveCompRegions(lane, collectionClips);
    for (const fragment of resolveCompingProgramme(lane.trackId, collectionClips, { lanes: [lane] }, timeline)) {
        if (
            fragment.type !== 'audio' ||
            !transformed.has(fragment.id) ||
            effectiveRegions.some(
                (region) => region.startBeat < fragment.endBeat && region.endBeat > fragment.startBeat
            )
        ) {
            continue;
        }
        const loop = projectClipLoopExpansion({
            clipDurationBeats: fragment.endBeat - fragment.startBeat,
            configuredLoopLengthBeats: fragment.loopLength,
            loopEnabled: fragment.loopEnabled ?? false,
        });
        const source = captureAudioSourceSnapshot(
            fragment,
            loop.loopLengthBeats,
            timeline.tempoAtBeat(fragment.startBeat)
        );
        if (source) {
            tiles.push({
                clipId: fragment.id,
                startBeat: fragment.startBeat,
                endBeat: fragment.endBeat,
                audioSource: source,
            });
        }
    }
}

function captureBaseGapSources(
    lane: TakeLane,
    input: CaptureTakeReKeyTransitionsInput,
    windows: readonly TakeReKeyClipWindow[]
): readonly AudioSourceTile[] | undefined {
    const collections = sourceClipCollectionsForLane(input, lane);
    if (collections.length === 0) {
        return lane.baseGapAudioSources;
    }
    const transformed = new Set(windows.map((window) => window.sourceClipId));
    const tiles = (lane.baseGapAudioSources ?? []).filter((tile) => !transformed.has(tile.clipId));
    const timeline = input.timeline ?? liveTempoTimeline;
    const captureContext = { lane, transformed, tiles, timeline };
    for (const collectionClips of collections) {
        captureCollectionBaseGapSources(captureContext, collectionClips);
    }
    const mapped: AudioSourceTile[] = [];
    for (const tile of tiles) {
        if (!transformed.has(tile.clipId)) {
            mapped.push(tile);
            continue;
        }
        for (const window of windows) {
            if (window.sourceClipId !== tile.clipId) {
                continue;
            }
            const start = Math.max(tile.startBeat, window.sourceStartBeat);
            const end = Math.min(tile.endBeat, window.sourceEndBeat);
            if (start >= end) {
                continue;
            }
            const delta = window.targetStartBeat - window.sourceStartBeat;
            mapped.push({
                clipId: window.targetClipId,
                startBeat: start + delta,
                endBeat: end + delta,
                audioSource: {
                    ...tile.audioSource,
                    startBeat: tile.audioSource.startBeat + delta,
                    loopOriginBeat: tile.audioSource.loopOriginBeat + delta,
                    audioLoopPassOriginBeat: tile.audioSource.audioLoopPassOriginBeat + delta,
                },
            });
        }
    }
    mapped.sort((a, b) => a.clipId.localeCompare(b.clipId) || a.startBeat - b.startBeat);
    return mapped.length > 0 || lane.baseGapAudioSources !== undefined ? mapped : undefined;
}

export function captureTakeReKeyTransitions(
    input: CaptureTakeReKeyTransitionsInput
): readonly TakeReKeyLaneTransition[] {
    const lanes = input.lanes ?? takeLaneStore.value?.lanes;
    if (!lanes || input.windowsByTrackId.size === 0) {
        return [];
    }

    const transitions: TakeReKeyLaneTransition[] = [];
    for (const lane of lanes) {
        const windows = input.windowsByTrackId.get(lane.trackId);
        if (!windows) {
            continue;
        }
        // Take ids are unique on every lane an app route can produce
        // (`createTake` mints a fresh UUID per take), which is what makes this
        // index a faithful per-id lookup. The store's sanitize does not
        // dedupe, so corrupt hydrated or merged state could hold duplicates:
        // the Map then keeps the last entry where a linear scan would find
        // the first — an accepted divergence on state no route produces.
        const takesById = new Map(lane.takes.map((take) => [take.id, take]));
        const takeMapping = mapLaneTakes(lane, groupWindowsByClipId(windows), input);
        // Movement test, not route identity: true when no window on the
        // track shifted — always the case on the excise route, which leaves
        // the gap, and also on a ripple delete that moved nothing right of
        // the span (a trim-only ripple). A stale-wide region's right-of-span
        // tail survives verbatim only then; any shifted window drops it (see
        // mapLaneRegions).
        const rightSideUnmoved = windows.every((window) => window.targetStartBeat === window.sourceStartBeat);
        const regionMapping = mapLaneRegions(
            lane,
            takesById,
            takeMapping.fragmentsBySourceTakeId,
            input,
            rightSideUnmoved,
            captureRegionAudioSources(lane, input)
        );
        const baseGaps = captureBaseGapSources(lane, input, windows);
        if (
            !takeMapping.takesChanged &&
            !regionMapping.regionsChanged &&
            valuesEqual(baseGaps, lane.baseGapAudioSources)
        ) {
            continue;
        }
        const transition: {
            laneId: string;
            trackId: string;
            takesBefore: Take[];
            takesAfter: Take[];
            regionsBefore: CompRegion[];
            regionsAfter: CompRegion[];
            baseGapAudioSourcesBefore?: readonly AudioSourceTile[];
            baseGapAudioSourcesAfter?: readonly AudioSourceTile[];
        } = {
            laneId: lane.id,
            trackId: lane.trackId,
            takesBefore: lane.takes,
            takesAfter: takeMapping.takesAfter,
            regionsBefore: regionMapping.regionsBefore,
            regionsAfter: regionMapping.regionsAfter,
        };
        if (lane.baseGapAudioSources !== undefined) {
            transition.baseGapAudioSourcesBefore = lane.baseGapAudioSources;
        }
        if (baseGaps !== undefined) {
            transition.baseGapAudioSourcesAfter = baseGaps;
        }
        transitions.push(transition);
    }
    return transitions;
}
