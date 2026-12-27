import { type ClipStateSnapshot } from '../../events/arrangementClipStateSnapshots';
import { type Clip } from '../../stores/trackStore';

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Structural compare over a JSON-shaped payload — the whole-value equality test for
 * anything this restore replaces outright rather than field by field.
 *
 * Safe to recurse without a cycle guard, and that safety is a property of the inputs
 * rather than of this function. Every value that reaches it is either a live store
 * value or a `structuredClone` of one taken moments earlier, and each of those stores
 * admits only JSON-safe scalars, arrays and plain records:
 * `normalize_device_state_value` in `trackStore` for a device-state chunk, the MIDI
 * store's own key validation for notes, and `readClipSatelliteEntry`'s normalizers for
 * a clip's satellites. Nothing here can be self-referential or a class instance.
 *
 * `Object.is` at the leaves rather than `===`, matching `parameterValuesMatch`. The
 * two values being compared are always in-session — an undo entry does not outlive
 * the project load that cleared the history — so neither side has been through the
 * JSON round trip that would normalize `-0` to `0`, and no arithmetic in the model
 * produces `NaN`. The distinction cannot arise without an author, which is the only
 * property this guard needs from it.
 */
export function structuralValueMatches(live: unknown, expected: unknown): boolean {
    if (Array.isArray(live) || Array.isArray(expected)) {
        if (!Array.isArray(live) || !Array.isArray(expected) || live.length !== expected.length) {
            return false;
        }
        return live.every((entry, index) => structuralValueMatches(entry, expected[index]));
    }
    if (isPlainRecord(live) || isPlainRecord(expected)) {
        if (!isPlainRecord(live) || !isPlainRecord(expected)) {
            return false;
        }
        const liveKeys = Object.keys(live);
        if (liveKeys.length !== Object.keys(expected).length) {
            return false;
        }
        return liveKeys.every((key) => structuralValueMatches(live[key], expected[key]));
    }
    return Object.is(live, expected);
}

/**
 * A field this guard deliberately does not compare. Returning `true` unconditionally
 * is the point: the field stays in its comparator table, so the mapped type still
 * refuses to compile when a new one appears, while recording that this particular one
 * must never be allowed to refuse an undo. Every use carries its reason beside it.
 */
export const notCompared = (): boolean => true;

/**
 * A `kneadState` reduced to the shape `ClipKneadState` declares, which is the only
 * shape that survives a document round trip.
 *
 * The live value's key set is not stable, and that instability has nothing to do with
 * the musician. `updateClipKneadState` writes the Knead module's own `KneadClipState`
 * straight onto the clip — wider than the field's declared type, which the compiler
 * misses because the value arrives as a variable rather than a fresh literal — while
 * `normalize_clip_knead_state` in `trackStore` rebuilds exactly the declared keys on
 * every document-origin projection: collaboration sync, merge-on-open, snapshot
 * install. None of those clear the undo stack and nothing re-widens the value
 * afterwards, so a snapshot taken before a projection and a live value taken after it
 * disagree on key count alone, over fields no user authored.
 *
 * `structuralValueMatches` requires identical key sets, so that disagreement would
 * refuse the undo — and `undo` leaves the conflicted entry on `past` reporting
 * nothing, killing the stack for the rest of the session. Projecting both sides onto
 * the declared contract makes the comparison depend only on what a user can author.
 *
 * `originalPitchCenterCents` is carried only when it is a finite number, mirroring
 * `normalize_clip_knead_blob`: that is what makes this comparison idempotent under the
 * round trip it exists to survive.
 */
type DeclaredKneadBlob = {
    id: string;
    startTime: number;
    endTime: number;
    pitchCenterCents: number;
    originalPitchCenterCents?: number;
    pitchCurveCents: number[];
    voicedConfidence: number;
};

type DeclaredKneadState = NonNullable<ClipStateSnapshot['kneadState']>;

function declaredKneadState(value: DeclaredKneadState | undefined): DeclaredKneadState | undefined {
    if (value === undefined) {
        return undefined;
    }
    return {
        blobs: value.blobs.map((blob) => {
            const normalized: DeclaredKneadBlob = {
                id: blob.id,
                startTime: blob.startTime,
                endTime: blob.endTime,
                pitchCenterCents: blob.pitchCenterCents,
                pitchCurveCents: [...blob.pitchCurveCents],
                voicedConfidence: blob.voicedConfidence,
            };
            if (typeof blob.originalPitchCenterCents === 'number' && Number.isFinite(blob.originalPitchCenterCents)) {
                normalized.originalPitchCenterCents = blob.originalPitchCenterCents;
            }
            return normalized;
        }),
        retuneSpeedMs: value.retuneSpeedMs,
        humanizePercent: value.humanizePercent,
        formantPreserve: value.formantPreserve,
    };
}

/**
 * One comparator per field `writeTrackClipState` replaces on a clip, keyed by `Clip`'s
 * own keys with `-?` so an added field does not compile until somebody decides how it
 * is compared. That gate is the entire reason this is a table rather than a deep
 * equality call.
 *
 * Comparing clip *contents* — not just the id sequence — is what this restore
 * actually needs. `updateClipInStore` replaces a clip in place at its existing index,
 * so every single-clip edit in the product leaves the id sequence byte-identical: a
 * guard that reads no further authorises overwriting position, length, gain, fades,
 * lock, colour, stretch, loop and retune state with the pre-operation values, and
 * reports it as a clean restore.
 *
 * The comparison is safe to make this wide because every field below is *authored*.
 * Three properties establish that, and all three had to hold:
 *
 * 1. No clip field is default-filled on the way in. `Clip` has no counterpart to
 *    `normalizeTrack`: `normalize_clip` in `trackStore` and `hydrateClip` in the
 *    `.sdaw` loader both copy an optional field only when it is already present and
 *    never synthesize one. So an absent field stays absent on both sides, and there
 *    is no load-time fill for a comparator to trip over.
 * 2. Nothing recomputes a clip field on a schedule, a render pass or a subscription.
 *    `buildTimelineRenderModel` reads these fields into a view model and writes none
 *    of them back — including `isLinkedInstance`, which it derives from
 *    `parentClipId` for display only.
 * 3. The writes that land asynchronously still carry an authored change. A recording
 *    buffer resolving onto `audioBufferId`, and a Knead pitch analysis resolving onto
 *    `kneadState`, both arrive on a later tick — but each follows from the musician
 *    arming and recording, or opening the Knead editor on that clip, and each leaves
 *    permanent project truth the restore would silently revert.
 *
 * That matters because the cost of over-refusing is worse than the loss being fixed:
 * `undo` leaves a conflicted entry on `past` and reports nothing to the user, so a
 * comparator that trips on churn nobody authored kills undo for the rest of the
 * session with every older edit stranded behind it.
 */
type ClipFieldComparators = {
    readonly [Key in keyof Clip]-?: (live: Clip, expected: ClipStateSnapshot) => boolean;
};

const CLIP_FIELD_COMPARATORS: ClipFieldComparators = {
    id: (live, expected) => live.id === expected.id,
    trackId: (live, expected) => live.trackId === expected.trackId,
    name: (live, expected) => live.name === expected.name,
    startBeat: (live, expected) => live.startBeat === expected.startBeat,
    endBeat: (live, expected) => live.endBeat === expected.endBeat,
    type: (live, expected) => live.type === expected.type,
    audioBufferId: (live, expected) => live.audioBufferId === expected.audioBufferId,
    originalAudioBufferId: (live, expected) => live.originalAudioBufferId === expected.originalAudioBufferId,
    denoisedAudioBufferId: (live, expected) => live.denoisedAudioBufferId === expected.denoisedAudioBufferId,
    fileId: (live, expected) => live.fileId === expected.fileId,
    assetHash: (live, expected) => live.assetHash === expected.assetHash,
    audioOffsetBeats: (live, expected) => live.audioOffsetBeats === expected.audioOffsetBeats,
    audioOffsetSeconds: (live, expected) => live.audioOffsetSeconds === expected.audioOffsetSeconds,
    audioUnwrappedOffsetSeconds: (live, expected) =>
        live.audioUnwrappedOffsetSeconds === expected.audioUnwrappedOffsetSeconds,
    audioLoopStartSeconds: (live, expected) => live.audioLoopStartSeconds === expected.audioLoopStartSeconds,
    audioLoopPassEntrySeconds: (live, expected) =>
        live.audioLoopPassEntrySeconds === expected.audioLoopPassEntrySeconds,
    audioLoopPassOriginBeat: (live, expected) => live.audioLoopPassOriginBeat === expected.audioLoopPassOriginBeat,
    midiOffsetBeats: (live, expected) => live.midiOffsetBeats === expected.midiOffsetBeats,
    fadeInBeats: (live, expected) => live.fadeInBeats === expected.fadeInBeats,
    fadeOutBeats: (live, expected) => live.fadeOutBeats === expected.fadeOutBeats,
    fadeInStartGain: (live, expected) => live.fadeInStartGain === expected.fadeInStartGain,
    fadeInEndGain: (live, expected) => live.fadeInEndGain === expected.fadeInEndGain,
    fadeOutStartGain: (live, expected) => live.fadeOutStartGain === expected.fadeOutStartGain,
    fadeOutEndGain: (live, expected) => live.fadeOutEndGain === expected.fadeOutEndGain,
    gain: (live, expected) => live.gain === expected.gain,
    color: (live, expected) => live.color === expected.color,
    locked: (live, expected) => live.locked === expected.locked,
    muted: (live, expected) => live.muted === expected.muted,
    stretchMode: (live, expected) => live.stretchMode === expected.stretchMode,
    stretchRatio: (live, expected) => live.stretchRatio === expected.stretchRatio,
    loopEnabled: (live, expected) => live.loopEnabled === expected.loopEnabled,
    loopLength: (live, expected) => live.loopLength === expected.loopLength,
    // Authored loop truth like `loopEnabled`: the anchor `setClipLoop` and a
    // looped clip's first start trim stamp, so a restore that reverted one
    // without the other would leave the loop window reading from the wrong
    // placement (#4988).
    loopOriginBeat: (live, expected) => live.loopOriginBeat === expected.loopOriginBeat,
    followAction: (live, expected) => live.followAction === expected.followAction,
    generating: (live, expected) => live.generating === expected.generating,
    isGhost: (live, expected) => live.isGhost === expected.isGhost,
    // Excluded: a view toggle that happens to be persisted, not clip content.
    // `toggleInlineEditing` flips it when the musician opens the in-place MIDI editor
    // on a clip, which is an ordinary thing to be doing on one clip of a track while
    // undoing an edit to another. Restoring a stale value closes an editor — visible,
    // and one click to reopen. Refusing the undo instead costs the whole undo stack,
    // silently, and that trade is never worth making for an editor's open state.
    isInlineEditing: notCompared,
    parentClipId: (live, expected) => live.parentClipId === expected.parentClipId,
    isLinkedInstance: (live, expected) => live.isLinkedInstance === expected.isLinkedInstance,
    skipMicroFadeIn: (live, expected) => live.skipMicroFadeIn === expected.skipMicroFadeIn,
    skipMicroFadeOut: (live, expected) => live.skipMicroFadeOut === expected.skipMicroFadeOut,
    sourceKeyRoot: (live, expected) => live.sourceKeyRoot === expected.sourceKeyRoot,
    sourceScaleName: (live, expected) => live.sourceScaleName === expected.sourceScaleName,
    overrides: (live, expected) => structuralValueMatches(live.overrides, expected.overrides),
    // Structural, over both sides projected onto the declared `ClipKneadState`
    // contract — see `declaredKneadState` for why the raw live value's key set is not
    // something a comparison may depend on. The retune edits this is here to protect
    // all live on the declared fields, and Knead's writes do not go through
    // `executeAppAction`, so nothing else files an undo entry for them.
    //
    // Compared only when the snapshot carries one, and that half-comparison is the
    // whole point. A clip acquires a `kneadState` merely by being *selected* while the
    // Knead editor is the open audio-edit mode: the editor mounts on whatever clip the
    // selection store names, its effect fires the pitch analysis for a clip with no
    // blobs, and `updateClipKneadState` seeds a default payload for a clip that had no
    // state at all — a fresh object every time, so its no-op short-circuit cannot fire.
    // Comparing an absent snapshot value against that seeded default refuses the undo,
    // and `undo` leaves the conflicted entry on `past` reporting nothing, so the whole
    // stack dies on the most ordinary vocal-editing gesture in the product.
    //
    // Skipping the comparison costs the musician nothing, because the snapshot has no
    // `kneadState` to restore either: `restoredClips` leaves the live value in place
    // rather than writing the absence back. A snapshot that *does* carry one is a
    // genuine retune the restore would throw away, and still conflicts.
    kneadState: (live, expected) =>
        expected.kneadState === undefined ||
        structuralValueMatches(declaredKneadState(live.kneadState), declaredKneadState(expected.kneadState)),
};

/**
 * Two clip collections hold the same clips, in the same order, with the same contents.
 * Positional and length-checked first, so an added, removed, split or reordered clip
 * still conflicts exactly as it did when this compared ids alone.
 */
export function clipsMatch(
    liveClips: readonly Clip[] | undefined,
    expectedClips: readonly ClipStateSnapshot[] | undefined
): boolean {
    const live = liveClips ?? [];
    const expected = expectedClips ?? [];
    if (live.length !== expected.length) {
        return false;
    }
    return live.every((clip, index) => {
        const expectedClip = expected[index];
        if (expectedClip === undefined) {
            return false;
        }
        return Object.values(CLIP_FIELD_COMPARATORS).every((matches) => matches(clip, expectedClip));
    });
}
