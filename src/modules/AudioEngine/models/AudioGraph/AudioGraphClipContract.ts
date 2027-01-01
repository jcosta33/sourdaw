import { type AudioGraphStripId } from './AudioGraphTargets';

/**
 * The material a playback reads from.
 *
 * `sourceId` is the identity and is what a backend addresses; `buffer` is the
 * **web realisation** of that identity and is the one payload in this contract
 * a native backend cannot receive — an `AudioBuffer` is a main-thread Web Audio
 * handle, while `daw-engine`'s material is channel vectors owned control-side.
 * The contract header's rule about node handles applies symmetrically to what is handed
 * *in*: the identity crosses the seam, the realisation does not.
 *
 * A backend resolves `sourceId` against whatever pool it owns, and one that
 * cannot — because it needs the buffer and did not get one — refuses the batch.
 * It never plays silence, because a silent clip is indistinguishable from a
 * correctly rendered rest.
 */
export type AudioGraphClipSource = Readonly<{
    /** Stable identity of the decoded material, addressable by any backend. */
    sourceId: string;
    /** Decoded material, for a backend whose material *is* an `AudioBuffer`. */
    buffer?: AudioBuffer;
}>;

/**
 * One playback of one piece of source material.
 *
 * Sample-accurate by construction: `startTime`, `sourceOffsetSeconds` and
 * `durationSeconds` are the three numbers that decide which frames are heard
 * and when, and they are given rather than derived so a loop iteration, a
 * region-start trim and a comped take are all the same command.
 */
export type AudioGraphClipPlayback = Readonly<{
    trackId: AudioGraphStripId;
    /** What is played. */
    source: AudioGraphClipSource;
    /** Absolute time on the backend's clock at which the first frame is heard. */
    startTime: number;
    /** Where playback enters the source material, in the source's own time. */
    sourceOffsetSeconds: number;
    /**
     * How long the clip sounds, on the **destination** timeline: a stretched
     * clip that plays for two seconds plays for two seconds whatever its rate.
     */
    durationSeconds: number;
    /**
     * Source frames consumed per destination frame. `1` is unmodified;
     * anything else is varispeed resampling (transposition/speed), matching
     * native `ClipPlayback::playback_rate` in `crates/daw-engine/src/timeline.rs`
     * (pitch-preserving stretch is a device-shaped transform, not a clip
     * attribute).
     */
    playbackRate: number;
    /** The clip's own level, as a linear amplitude. */
    gain: number;
    /**
     * The clip's gain-envelope curve, in destination seconds (#2865). Absent
     * when the clip carries no envelope — or when the producer addresses a
     * backend that cannot apply one: the native wire has no envelope
     * vocabulary, its serializer **refuses** a playback that carries this
     * field rather than silently printing the clip without its curve, and the
     * native producers gate envelope-carrying clips back onto the Web Audio
     * carrier instead of sending them at all.
     */
    envelope?: readonly AudioGraphClipEnvelopeAnchor[];
    /** Per-clip fades, and the anti-click floor both of them are held to. */
    fade: AudioGraphClipFade;
    /**
     * The loop passes this playback sounds on. Absent means every pass, which
     * is what an offline render and every playback that never meets a loop
     * seam ask for. The live producer scopes the parts of a compensated clip
     * that its delay carries across a seam (`splitPlaybackAtLoopSeam`).
     */
    passScope?: AudioGraphClipPassScope;
    /**
     * The stretch of this playback that sounds, and where. Absent means the
     * whole playback, which is what every producer sends but the loop seam
     * split and the desktop export at a region end. A windowed playback states
     * the parent's own fields unchanged, so the engine reads its fades, source
     * and gain at the window's position inside the parent. Only the native
     * engine plays one; the Web Audio carrier refuses it.
     */
    window?: AudioGraphClipWindow;
}>;

/**
 * A window onto a clip playback, in whole frames at `sampleRate`: the
 * parent's frames `[fromFrame, toFrame)`, counted from its first frame, sound
 * from the absolute timeline frame `atFrame`. Mirrors native `ClipWindowPayload`.
 */
export type AudioGraphClipWindow = Readonly<{
    fromFrame: number;
    toFrame: number;
    atFrame: number;
    /** The engine rate the frames are counted at; the engine refuses any other. */
    sampleRate: number;
    /**
     * Frames at the window's end over which its level also ramps linearly to
     * zero, on top of the parent's fades; held to the window's length. Absent
     * means none, which is what a loop seam cut sends.
     */
    closingFadeFrames?: number;
}>;

/**
 * Which passes round an active loop a playback sounds on: every pass, only
 * the pass the transport entered on (no wrap since play start or a locate),
 * or only the passes a wrap began. Mirrors native `ClipPassScope`.
 */
export type AudioGraphClipPassScope = 'every-pass' | 'entry-pass' | 'after-wrap';

/**
 * One anchor of a clip's gain-envelope curve: when the curve reaches this
 * level, as a linear amplitude. Unfolded — a backend folds the series to its
 * own audible start, exactly as the Web Audio scheduler does at
 * `max(soundStartTime, now)`.
 */
export type AudioGraphClipEnvelopeAnchor = Readonly<{
    timeSec: number;
    gain: number;
}>;

/**
 * How a clip's level enters and leaves.
 *
 * A clip **always** fades, even when the user set no fade: starting or stopping
 * a buffer on a non-zero sample steps the output and clicks. `microFadeSeconds`
 * is that floor, and it is also the minimum a user's own fade is held to.
 * Either side may be suppressed — a loop iteration that continues from the
 * previous one must not re-fade at the seam — which is what `fadeIn` and
 * `fadeOut` being absent means.
 */
export type AudioGraphFadeInterval = Readonly<{
    startTime: number;
    endTime: number;
    startGain: number;
    endGain: number;
}>;

export type AudioGraphFractionalFadeIntervals =
    | Readonly<{ fadeIn: AudioGraphFadeInterval; fadeOut?: AudioGraphFadeInterval }>
    | Readonly<{ fadeIn?: AudioGraphFadeInterval; fadeOut: AudioGraphFadeInterval }>;

export type AudioGraphClipFade = Readonly<{
    /**
     * Absent when this playback continues an unbroken sound. Present with no
     * `reachesFullAt` when the clip carries no fade of its own and only the
     * anti-click floor applies.
     *
     * Absolute rather than a duration for the same reason the playback itself
     * is: every edge in this command is addressed on one clock, so a backend
     * never has to add two numbers that were rounded separately to find out
     * which frame something happens on.
     */
    fadeIn?: Readonly<{ reachesFullAt?: number }>;
    /** Absent when the sound continues past this playback. */
    fadeOut?: Readonly<{ beginsAt?: number }>;
    /** The anti-click floor, applied whether or not the user asked for a fade. */
    microFadeSeconds: number;
    fractionalIntervals?: AudioGraphFractionalFadeIntervals;
}>;

export type AudioGraphScheduleClipCommand = Readonly<{
    kind: 'schedule-clip';
    playback: AudioGraphClipPlayback;
}>;

/**
 * Take every clip earlier batches scheduled off a track strip.
 *
 * With `schedule-clip` after it in the same batch, this re-places a strip's
 * programme under a running play without rebuilding the strip: a batch is one
 * visibility, so no block renders the strip with its clips half replaced. The
 * live session sends the pair when the loop region moves, because the seam
 * law cuts a compensated clip where the loop is.
 */
export type AudioGraphClearClipsCommand = Readonly<{
    kind: 'clear-clips';
    trackId: AudioGraphStripId;
}>;
