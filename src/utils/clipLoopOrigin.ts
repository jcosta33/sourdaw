/**
 * The loop anchor a start trim must not move (#4988).
 *
 * A looped clip's content offset answers "where does the clip's head enter its
 * material", and a start trim advances it — that is the trim working. What the
 * trim must not do is move the loop region and the per-pass occurrence count
 * with it: per the convention trimming shows a different portion of the same
 * loop. `Clip.loopOriginBeat` carries the timeline beat the loop was
 * established at (loop enable, or the first trim of a clip born looped), and
 * every loop-window reader derives the trim's advance from it:
 *
 *     advanceBeats = clip.startBeat - (clip.loopOriginBeat ?? clip.startBeat)
 *
 * An absent field derives an advance of zero, which reproduces the
 * pre-anchor behavior exactly — legacy projects read as they always did.
 *
 * The anchor is inert while the loop is off (`setClipLoop` deliberately keeps
 * it for a later enable to restamp), so these readers treat it as absent
 * whenever `loopEnabled` is not true: a stale anchor from a past enable must
 * not wrap an unlooped clip's read at a boundary nothing loops on.
 */

import { countClipLoopPasses, projectClipLoopExpansion } from './clipLoopProjection';

export type ClipLoopOriginInput = Readonly<{
    startBeat: number;
    loopOriginBeat: number | undefined;
    /** The anchor reads only while the loop is on; otherwise it is absent. */
    loopEnabled: boolean;
}>;

/**
 * Whether the clip carries an anchor a reader may derive from. A non-finite
 * value is corruption, not an anchor: it can reach clip state through a store
 * updater, which — unlike `normalize_clip` — applies no finiteness guard, and
 * `startBeat - Infinity` would derive a `NaN` loop window whose segment
 * extents survive every `<= 0` death guard and reach `source.start()` as the
 * RangeError that kills a scheduler tick. Every reader degrades the same way
 * the CRDT normalizer does: the anchor is absent, the advance is zero.
 */
function isPresentLoopOriginBeat(loopOriginBeat: number | undefined): loopOriginBeat is number {
    return loopOriginBeat !== undefined && Number.isFinite(loopOriginBeat);
}

/** How far start trims have advanced this clip's head past its loop anchor. */
export function resolveClipLoopOriginAdvance({ startBeat, loopOriginBeat, loopEnabled }: ClipLoopOriginInput): number {
    if (loopEnabled !== true || !isPresentLoopOriginBeat(loopOriginBeat)) {
        return 0;
    }
    return startBeat - loopOriginBeat;
}

export type ClipAudibleWindowInput = Readonly<{
    startBeat: number;
    endBeat: number;
    midiOffsetBeats?: number;
    loopEnabled?: boolean;
    loopLength?: number;
    loopOriginBeat?: number;
}>;

export type ClipAudibleWindow = Readonly<{
    /** Start of the span playback renders, in stored (clip-relative) note beats. */
    startBeat: number;
    /** End of that span; nothing at or past it sounds. */
    endBeat: number;
    /** Span of one pass: the clip's visual length, or the loop length while looping. */
    windowLengthBeats: number;
}>;

/**
 * The span of stored-note time one pass of a clip renders: from the clip's
 * MIDI offset, carried back by a loop anchor's trim advance, for the clip's
 * length or its loop length while looping. Returns `undefined` for a clip
 * without a finite positive length.
 */
export function resolveClipAudibleWindow(clip: ClipAudibleWindowInput): ClipAudibleWindow | undefined {
    const clipDurationBeats = clip.endBeat - clip.startBeat;
    if (!Number.isFinite(clipDurationBeats) || clipDurationBeats <= 0) {
        return undefined;
    }
    const loopEnabled = clip.loopEnabled ?? false;
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled,
    });
    const advanceBeats = resolveClipLoopOriginAdvance({
        startBeat: clip.startBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled,
    });
    const startBeat = (clip.midiOffsetBeats ?? 0) - advanceBeats;
    return { startBeat, endBeat: startBeat + loopLengthBeats, windowLengthBeats: loopLengthBeats };
}

/**
 * Earliest stored clip-relative beat rendered and editable in the piano roll
 * and control lanes: `0` unless a start-trimmed loop shifts the audible window
 * to negative beats.
 */
export function resolveClipBeatOrigin(clip: ClipAudibleWindowInput | undefined | null): number {
    if (!clip) {
        return 0;
    }
    const window = resolveClipAudibleWindow(clip);
    if (window === undefined || !Number.isFinite(window.startBeat)) {
        return 0;
    }
    return Math.min(0, window.startBeat) || 0;
}

export type ClipSongGridOriginInput = Readonly<{
    startBeat: number;
    endBeat?: number;
    midiOffsetBeats?: number;
    loopEnabled?: boolean;
    loopLength?: number;
    loopOriginBeat?: number;
}>;

function resolveAnchoredHeadOrigin(
    clipStartBeat: number,
    midiOffsetBeats: number,
    window: ClipAudibleWindow,
    advanceBeats: number
): number {
    const anchorGeometry = resolveClipLoopAnchorGeometry({
        clipStartBeat,
        midiOffsetBeats,
        loopLengthBeats: window.windowLengthBeats,
        loopAdvanceBeats: advanceBeats,
    });
    if (anchorGeometry.headOnSeam && anchorGeometry.remainderBeats > 0) {
        let origin = anchorGeometry.firstPassStartBeat - anchorGeometry.entryOffsetBeat;
        if (anchorGeometry.remainderBeats > CLIP_LOOP_WINDOW_BEAT_TOLERANCE) {
            origin += window.windowLengthBeats;
        }
        return origin || 0;
    }
    return anchorGeometry.firstPassStartBeat - window.startBeat || 0;
}

function resolveAnchoredLoopSongGridOrigin(
    clip: ClipSongGridOriginInput,
    midiOffsetBeats: number
): number | undefined {
    if (clip.loopEnabled !== true || clip.endBeat === undefined || !Number.isFinite(clip.endBeat)) {
        return undefined;
    }
    const window = resolveClipAudibleWindow({
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        midiOffsetBeats,
        loopEnabled: true,
        loopLength: clip.loopLength,
        loopOriginBeat: clip.loopOriginBeat,
    });
    const advanceBeats = resolveClipLoopOriginAdvance({
        startBeat: clip.startBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: true,
    });
    if (window === undefined || advanceBeats === 0) {
        return undefined;
    }
    return resolveAnchoredHeadOrigin(clip.startBeat, midiOffsetBeats, window, advanceBeats);
}

/**
 * Song-beat offset added to a clip-relative beat to land on the song grid:
 * the first pass's origin in playback coordinates.
 */
export function resolveClipSongGridOrigin(clip: ClipSongGridOriginInput | undefined | null): number {
    if (!clip || !Number.isFinite(clip.startBeat)) {
        return 0;
    }
    let midiOffsetBeats = 0;
    if (clip.midiOffsetBeats !== undefined && Number.isFinite(clip.midiOffsetBeats)) {
        midiOffsetBeats = clip.midiOffsetBeats;
    }
    const anchoredOrigin = resolveAnchoredLoopSongGridOrigin(clip, midiOffsetBeats);
    if (anchoredOrigin !== undefined) {
        return anchoredOrigin;
    }
    return clip.startBeat - midiOffsetBeats || 0;
}

/**
 * The source-anchored start the occurrence index and comping resolvers stamp:
 * the anchor's start while the loop is on, the clip's own start otherwise —
 * the pre-anchor reading — so a stale anchor from a past enable never
 * re-rolls a de-looped clip's passes, and a non-finite one never stamps an
 * occurrence window measured from Infinity.
 */
export function resolveLoopAnchoredStartBeat({ startBeat, loopOriginBeat, loopEnabled }: ClipLoopOriginInput): number {
    return loopEnabled === true && isPresentLoopOriginBeat(loopOriginBeat) ? loopOriginBeat : startBeat;
}

type ClipLoopedOffsetInput = Readonly<{
    offsetBeats: number;
    loopEnabled: boolean;
    clipDurationBeats: number;
    configuredLoopLengthBeats: number | undefined;
}>;

/** Positive phase inside `[0, divisor)`, avoiding `+ divisor` rounding noise when already nonnegative. */
export function positiveLoopModulo(value: number, divisor: number): number {
    const phase = value % divisor;
    if (phase < 0) {
        return (phase + divisor) % divisor;
    }
    return phase === 0 ? 0 : phase;
}

/**
 * Float-modulo drift across decimal loop multiples (`0.9 - 0.3` modulo `0.3`)
 * is ~1e-16 per beat and must snap to an exact seam, whereas deliberate
 * sub-tolerance trims (~1e-10) keep their non-zero `remainderBeats`.
 */
export const LOOP_MODULO_NOISE_TOLERANCE = 1e-12;

export type ClipLoopAnchorGeometry = Readonly<{
    remainderBeats: number;
    headOnSeam: boolean;
    firstPassStartBeat: number;
    regionStartBeat: number;
    entryOffsetBeat: number;
}>;

function snapLoopRemainder(
    loopAdvanceBeats: number,
    loopLengthBeats: number
): { rawRemainder: number; remainderIsFloatNoise: boolean; remainderBeats: number } {
    const rawRemainder = positiveLoopModulo(loopAdvanceBeats, loopLengthBeats);
    const remainderIsFloatNoise =
        rawRemainder <= LOOP_MODULO_NOISE_TOLERANCE || loopLengthBeats - rawRemainder <= LOOP_MODULO_NOISE_TOLERANCE;
    return {
        rawRemainder,
        remainderIsFloatNoise,
        remainderBeats: remainderIsFloatNoise ? 0 : rawRemainder,
    };
}

function entryWindowCeilingTolerance(spanBeats: number): number {
    if (spanBeats > CLIP_LOOP_WINDOW_BEAT_TOLERANCE) {
        return CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
    }
    if (spanBeats > LOOP_MODULO_NOISE_TOLERANCE) {
        return LOOP_MODULO_NOISE_TOLERANCE;
    }
    return 0;
}

/**
 * Shared anchor-pass geometry for note and controller loop projections:
 * entry window offset, anchor-grid first pass start, and wrapped region start.
 */
export function resolveClipLoopAnchorGeometry({
    clipStartBeat,
    midiOffsetBeats,
    loopLengthBeats,
    loopAdvanceBeats,
}: {
    clipStartBeat: number;
    midiOffsetBeats: number;
    loopLengthBeats: number;
    loopAdvanceBeats: number;
}): ClipLoopAnchorGeometry {
    const { rawRemainder, remainderIsFloatNoise, remainderBeats } = snapLoopRemainder(
        loopAdvanceBeats,
        loopLengthBeats
    );
    const headOnSeam =
        rawRemainder <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE ||
        loopLengthBeats - rawRemainder <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
    const firstPassStartBeat = clipStartBeat - (headOnSeam ? 0 : rawRemainder);
    const regionStartBeat = midiOffsetBeats - loopAdvanceBeats;
    const wholeLoops = Math.round((loopAdvanceBeats - remainderBeats) / loopLengthBeats);
    let entryOffsetBeat: number;
    if (remainderIsFloatNoise) {
        entryOffsetBeat = regionStartBeat;
    } else if (wholeLoops === 0) {
        entryOffsetBeat = midiOffsetBeats;
    } else {
        entryOffsetBeat = midiOffsetBeats - wholeLoops * loopLengthBeats;
    }
    return { remainderBeats, headOnSeam, firstPassStartBeat, regionStartBeat, entryOffsetBeat };
}

/**
 * The content offset a looped clip stores: `offsetBeats` itself while the loop
 * is off, and its phase inside `[0, loopLength)` while the loop is on — the
 * same projection `projectClipLoopExpansion` gives the scheduling loop, so a
 * figure past the loop (a whole-loop advance, or a slip that crossed the
 * region end) stores as the equivalent phase instead of a raw figure the
 * loop-window readers would read one loop away from the material.
 *
 * Shared by every writer that re-bases a looped clip's content offset
 * (`trimClipStart`, `slipClipContent`) so the wrap cannot drift between them.
 */
export function resolveLoopedOffsetBeats({
    offsetBeats,
    loopEnabled,
    clipDurationBeats,
    configuredLoopLengthBeats,
}: ClipLoopedOffsetInput): number {
    if (!loopEnabled) {
        return offsetBeats;
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats,
        configuredLoopLengthBeats,
        loopEnabled,
    });
    // `%` is exact, so a figure already inside the loop keeps its exact value; only a negative phase is lifted.
    // Adding the loop length to a phase that needs no lift would leave float noise the writers shift rows by.
    return positiveLoopModulo(offsetBeats, loopLengthBeats);
}

/**
 * The membership law for the readers that own candidates at absolute or
 * rack-owned coordinates — the Yeast chains, live and offline. A looped clip
 * admits exactly the rows `isBeatInClipLoopWindow` admits on the synth route:
 * the anchored window when the clip carries one, and `relative < loopLength`
 * when it does not, so a row stored at or past the loop length sounds on no
 * pass of any route — the loop brace, not the stored row, bounds what a pass
 * plays. A clip with its loop off admits unconditionally: these readers
 * preselect their candidates by scheduler window, and the clip end bounds them.
 */
export function isBeatInEnabledClipLoopWindow(input: ClipLoopWindowMembershipInput): boolean {
    if (input.loopEnabled !== true) {
        return true;
    }
    return isBeatInClipLoopWindow(input);
}

type ClipLoopOriginShiftInput = Readonly<{
    loopOriginBeat?: number;
}>;

/**
 * The loop anchor after a whole-clip relocation by `deltaBeats` — a drag,
 * nudge, ripple shift, time-operation shift, or a duplicate or paste placed
 * elsewhere. A relocation changes neither the content offset nor the loop
 * phase, so the anchor rides the same delta and the advance
 * (`startBeat - loopOriginBeat`) — the loop window and the per-pass occurrence
 * count with it — is preserved exactly. A clip with no anchor stays
 * unanchored, which reads as an advance of zero.
 */
export function shiftLoopOrigin({ loopOriginBeat }: ClipLoopOriginShiftInput, deltaBeats: number): number | undefined {
    return loopOriginBeat === undefined ? undefined : loopOriginBeat + deltaBeats;
}

/**
 * The spread entry a clip writer emits for a resolved anchor value. A clip with
 * no anchor stays unanchored by leaving the key absent, never by writing it
 * `undefined`: clip objects carry optional fields either present or absent (the
 * CRDT normalizer rebuilds them that way), and the global time operations
 * compare their inverse plans' clip snapshots structurally against the
 * normalized live state, so an explicit-undefined key could never match the
 * state it was captured from — and is rejected outright by the codec's plan
 * encode, silently refusing the whole operation.
 */
export function loopOriginEntry(
    loopOriginBeat: number | undefined
): { loopOriginBeat: number } | Record<string, never> {
    return loopOriginBeat === undefined ? {} : { loopOriginBeat };
}

/**
 * The spread entry a whole-clip relocation writes for the loop anchor.
 */
export function shiftLoopOriginEntry(
    clip: ClipLoopOriginShiftInput,
    deltaBeats: number
): { loopOriginBeat: number } | Record<string, never> {
    return loopOriginEntry(shiftLoopOrigin(clip, deltaBeats));
}

/**
 * The spread entry a fragment writer emits after re-basing its clip's notes —
 * a split fragment that rewrites `midiOffsetBeats` to 0 and re-bases the notes
 * it keeps lives in a fresh coordinate basis the source's anchor has no
 * meaning in: carried through, the old anchor derives a spurious advance
 * whose window silences the surviving material. The anchor that reads the
 * fresh basis correctly is the fragment's own start — advance zero, the loop
 * window opening at the head, exactly what the pre-anchor reading admits — so
 * an anchored source re-stamps there, and a source with no anchor keeps the
 * key absent (the entry law above). Only a fragment that re-bases its notes
 * takes this entry: a looping MIDI source's fragment keeps the source's basis
 * instead (`midiFragmentWindowEntry`).
 */
export function restampLoopOriginEntry(
    clip: ClipLoopOriginShiftInput,
    anchoredStartBeat: number
): { loopOriginBeat: number } | Record<string, never> {
    return loopOriginEntry(clip.loopOriginBeat === undefined ? undefined : anchoredStartBeat);
}

type MidiFragmentSource = Readonly<{
    type: string;
    startBeat: number;
    endBeat: number;
    midiOffsetBeats?: number;
    loopEnabled?: boolean;
    loopLength?: number;
    loopOriginBeat?: number;
}>;

/**
 * Whether a cut through this clip must keep the loop phase: a looping MIDI
 * clip plays the same loop region on every pass, so any fragment cut from it
 * carries the whole region rather than only the rows after the cut.
 */
export function continuesLoopingMidiPhase(clip: Pick<MidiFragmentSource, 'type' | 'loopEnabled'>): boolean {
    return clip.type === 'midi' && clip.loopEnabled === true;
}

type LoopLengthSource = Readonly<{
    startBeat: number;
    endBeat: number;
    loopLength?: number;
}>;

/** The loop length a looping clip plays now: its usable stored length, or else its own duration. */
function playedClipLoopLengthBeats(clip: LoopLengthSource): number {
    return projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    }).loopLengthBeats;
}

/**
 * The spread entry that writes out the length a clip plays when it stores no
 * usable one, so that moving its end repeats that content instead of growing
 * the loop with it. A clip with a usable stored length, or with no length to
 * write, keeps what it has.
 */
export function unstoredLoopLengthEntry(clip: LoopLengthSource): { loopLength: number } | Record<string, never> {
    const storesUsableLength = clip.loopLength !== undefined && Number.isFinite(clip.loopLength) && clip.loopLength > 0;
    const durationBeats = clip.endBeat - clip.startBeat;
    if (storesUsableLength || !Number.isFinite(durationBeats) || durationBeats <= 0) {
        return {};
    }
    return { loopLength: playedClipLoopLengthBeats(clip) };
}

/**
 * The loop length both fragments of a looping MIDI cut store: the length the
 * source played, written out, because a clip with no `loopLength` loops its
 * own duration and a fragment is shorter than its source.
 */
export function loopingMidiLengthEntry(
    clip: Pick<MidiFragmentSource, 'type' | 'startBeat' | 'endBeat' | 'loopEnabled' | 'loopLength'>
): { loopLength: number } | Record<string, never> {
    if (!continuesLoopingMidiPhase(clip)) {
        return {};
    }
    return { loopLength: playedClipLoopLengthBeats(clip) };
}

/**
 * The content fields of a MIDI fragment cut from `clip`: the fragment plays
 * the source's material from the source timeline beat `cutBeat` on, with its
 * head at `fragmentStartBeat` (the cut itself for a split, the start of the
 * deleted span after a Delete Time).
 *
 * A fragment of a clip that does not loop re-bases its notes onto offset 0
 * and re-stamps its anchor (`restampLoopOriginEntry`).
 *
 * A looping clip's fragment cannot re-base: the rows after the cut are not
 * the loop, and looping them from the head restarts the loop at the cut, so
 * every pass after a cut that falls off the loop grid plays the wrong beat.
 * It keeps every row in the source's basis (`copiesLoopMaterial`) and becomes
 * the source trimmed to `cutBeat` and moved to `fragmentStartBeat`: the
 * content offset advances by the cut's timeline delta, the anchor rides the
 * move (an unanchored source anchors at its own start, the advance-zero
 * reading it played with, as a first trim does), and the loop length is the
 * source's (`loopingMidiLengthEntry`). The offset is not wrapped into the
 * loop, so the rows stay exactly the source's: every reader reads
 * `note.startBeat - midiOffsetBeats`, which a wrap and its row shift would
 * leave unchanged.
 */
export function midiFragmentWindowEntry(
    clip: MidiFragmentSource,
    cutBeat: number,
    fragmentStartBeat: number
):
    | { midiOffsetBeats: number; loopOriginBeat: number; loopLength?: number }
    | { midiOffsetBeats: number; loopOriginBeat?: number } {
    if (!continuesLoopingMidiPhase(clip)) {
        return { midiOffsetBeats: 0, ...restampLoopOriginEntry(clip, fragmentStartBeat) };
    }
    const sourceAnchorBeat = resolveLoopAnchoredStartBeat({
        startBeat: clip.startBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: true,
    });
    return {
        midiOffsetBeats: (clip.midiOffsetBeats ?? 0) + (cutBeat - clip.startBeat),
        ...loopingMidiLengthEntry(clip),
        loopOriginBeat: sourceAnchorBeat + (fragmentStartBeat - cutBeat),
    };
}

/**
 * Beats closer than this are one instant — the same tolerance
 * `src/modules/MIDI/models/SameBeatTolerance.ts` gives the loop, groove, and
 * export machinery (`src/utils` never imports domain modules, so the value is
 * restated here). Projected beats on non-dyadic grids miss the exact figure by
 * about 1e-16 per beat, six orders below any length a musician places.
 */
export const CLIP_LOOP_WINDOW_BEAT_TOLERANCE = 1e-9;

/**
 * Whether a clip still holds a recorded loop anchor. A move and its undo can
 * bring an anchor back a rounding step off, so the two are compared as beats.
 */
export function holdsLoopAnchorBeat(heldBeat: number | undefined, recordedBeat: number): boolean {
    return heldBeat !== undefined && Math.abs(heldBeat - recordedBeat) <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
}

type ClipLoopWindowMembershipInput = Readonly<{
    /**
     * The candidate's position in the coordinate the loop window reads. Every
     * gate paired with a projection reads the figure that projection windows
     * on: the synth chain grooves first (`getGrooveProjection`'s order law),
     * so its gates pass the committed-grooved content start minus
     * `midiOffsetBeats`; the rack chains admit stored rows before their own
     * groove phase and pass `note.startBeat - midiOffsetBeats`.
     */
    relativeBeat: number;
    startBeat: number;
    loopOriginBeat: number | undefined;
    loopLengthBeats: number;
    /** The anchor reads only while the loop is on; otherwise it is absent. */
    loopEnabled: boolean;
}>;

/**
 * Whether a candidate sits inside a looped clip's loop window.
 *
 * The pre-anchor law admitted everything below the loop length — a one-sided
 * bound whose ceiling slid right with every trim, admitting material the loop
 * never covered. The anchored law is the half-open region the clip was looped
 * with, carried backwards by the trim advance in the offset-relative
 * coordinate: `[−advance, loopLength − advance)`. Notes at or past the region
 * end stay out of every pass however far the clip is trimmed. Boundary reads
 * carry `CLIP_LOOP_WINDOW_BEAT_TOLERANCE` because the two coordinate chains
 * behind the comparison can disagree by an ulp; the tolerance keeps that drift
 * from flipping admission.
 *
 * Without an anchor — absent, or present-but-stale while the loop is off —
 * the window falls back to the pre-anchor law.
 */
export function isBeatInClipLoopWindow({
    relativeBeat,
    startBeat,
    loopOriginBeat,
    loopLengthBeats,
    loopEnabled,
}: ClipLoopWindowMembershipInput): boolean {
    if (loopEnabled !== true) {
        return relativeBeat < loopLengthBeats;
    }
    if (!isPresentLoopOriginBeat(loopOriginBeat)) {
        return relativeBeat < loopLengthBeats - entryWindowCeilingTolerance(loopLengthBeats);
    }
    const advanceBeats = resolveClipLoopOriginAdvance({ startBeat, loopOriginBeat, loopEnabled });
    const windowFloorBeat = -advanceBeats;
    const remainderBeats = loopLengthBeats > 0 ? snapLoopRemainder(advanceBeats, loopLengthBeats).remainderBeats : 0;
    const entrySpanBeats = remainderBeats === 0 ? loopLengthBeats : loopLengthBeats - remainderBeats;
    return (
        relativeBeat >= windowFloorBeat - CLIP_LOOP_WINDOW_BEAT_TOLERANCE &&
        relativeBeat < windowFloorBeat + loopLengthBeats - entryWindowCeilingTolerance(entrySpanBeats)
    );
}

type ClipLoopPassGridInput = ClipLoopOriginInput &
    Readonly<{
        endBeat: number;
        loopLengthBeats: number;
        /** The expansion's pass count from the clip's own head (`projectClipLoopExpansion`). */
        iterationCount: number;
    }>;

type ClipLoopPassGrid = Readonly<{
    /** Where pass 0 opens: the anchor's last seam at or before the head. Each later pass opens a loop after it. */
    firstPassStartBeat: number;
    /** How many passes reach the clip, the first and last of them partial. */
    passCount: number;
    /**
     * The first pass's occurrence relative to the anchor's own pass when a
     * leftward trim opened passes ahead of the anchor (a negative advance), zero
     * otherwise: added to the occurrence the source start yields, it keeps the
     * anchor's pass on the occurrence it had before the trim.
     */
    passesAheadOfAnchor: number;
}>;

/**
 * The pass grid every MIDI loop reader iterates (#4988). Passes open on the
 * seams the loop anchor laid down, not on the clip's own head, so a looping
 * clip trimmed or cut off that grid cuts and re-strikes notes, and counts
 * occurrences, exactly where the uncut source does. Inside a pass a row plays
 * at `relative + advance`, its phase in the anchored loop, which the anchored
 * window (`isBeatInClipLoopWindow`) keeps inside `[0, loopLength)`.
 *
 * The head's distance past its seam is the advance reduced into the loop; a
 * remainder within `CLIP_LOOP_WINDOW_BEAT_TOLERANCE` of either seam is the seam.
 * Without an anchor, or with the head on a seam, the grid is the expansion
 * unchanged: passes from the head, `iterationCount` of them.
 */
export function resolveClipLoopPassGrid({
    startBeat,
    endBeat,
    loopOriginBeat,
    loopEnabled,
    loopLengthBeats,
    iterationCount,
}: ClipLoopPassGridInput): ClipLoopPassGrid {
    const advanceBeats = resolveClipLoopOriginAdvance({ startBeat, loopOriginBeat, loopEnabled });
    if (advanceBeats === 0 || !(loopLengthBeats > 0)) {
        return { firstPassStartBeat: startBeat, passCount: iterationCount, passesAheadOfAnchor: 0 };
    }
    const remainderBeats = positiveLoopModulo(advanceBeats, loopLengthBeats);
    const headOnSeam =
        remainderBeats <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE ||
        loopLengthBeats - remainderBeats <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
    const headPastSeamBeats = headOnSeam ? 0 : remainderBeats;
    const passesAheadOfAnchor = advanceBeats < 0 ? Math.round((advanceBeats - headPastSeamBeats) / loopLengthBeats) : 0;
    if (headOnSeam) {
        return { firstPassStartBeat: startBeat, passCount: iterationCount, passesAheadOfAnchor };
    }
    return {
        firstPassStartBeat: startBeat - headPastSeamBeats,
        passCount: countClipLoopPasses(endBeat - startBeat + headPastSeamBeats, loopLengthBeats),
        passesAheadOfAnchor,
    };
}
