/**
 * The id of a strip — a track or a bus, drawn from one space.
 *
 * Named rather than left as a bare `string` so that a field called `trackId`
 * carrying a bus id reads as the law it is, not as a mistake. See the
 * addressing section in the contract header.
 */
export type AudioGraphStripId = string;

/**
 * Where a send taps the strip.
 *
 * A pre-fader send taps ahead of the fader and the mute gate — that is what
 * makes a cue or monitor mix keep working while the engineer pulls the fader
 * down — and therefore *behind* the solo gate, which is the whole reason the
 * solo gate is a separate node. A post-fader send taps after the panner, so it
 * rides the fader.
 */
export type AudioGraphSendTap = 'pre-fader' | 'post-fader';

/**
 * Where a strip's output goes.
 *
 * `bus` and `track` are the same id space (see the contract header): the distinction is
 * what the caller *believes* the destination is, and a backend that finds the
 * id in the other registry may honour it. A destination this backend cannot
 * route to is refused, never dropped.
 */
export type AudioGraphRouteTarget =
    | Readonly<{ kind: 'master' }>
    | Readonly<{ kind: 'bus'; busId: AudioGraphStripId }>
    | Readonly<{ kind: 'track'; trackId: AudioGraphStripId }>;

/**
 * The mixer state a strip is built with.
 *
 * `gain` and `pan` are **project truth in project units** — a linear amplitude
 * that may sit above the fader ceiling, and a pan on this app's −50…50 scale.
 * The backend owns the level law: it applies the fader clamp and the pan scale
 * itself, so a stored gain above unity cannot render louder than it plays back
 * and a second implementation of the clamp cannot drift from the first.
 *
 * `vcaMultiplier` folds in *before* the clamp, which is the order the live
 * strip composes in: clamping first and multiplying after is a different number
 * whenever the product crosses unity.
 */
export type AudioGraphStripState = Readonly<{
    /** Stored linear amplitude, before the fader clamp and before the VCA fold. */
    gain: number;
    /** −50…50, this app's pan scale. */
    pan: number;
    /** The post-fader mute gate. */
    muted: boolean;
    /**
     * The pre-fader solo gate — silencing a track the engineer is not
     * listening to, upstream of its send taps. Distinct from `muted` so
     * releasing solo cannot clear a mute the user actually pressed.
     */
    soloGated: boolean;
    /**
     * Whether `soloGated` is the shared solo planner's resolved gate and must
     * be used as-is, including when it is open. Omitted when no resolved gate
     * is supplied, in which case the graph backend derives the gate from
     * `soloed`, `soloSafe` and VCA state.
     */
    soloGateAuthoritative?: boolean;
    /** Whether the strip's direct output is muted while keeping its send feeders open. */
    directOutputMuted?: boolean;
    /** The track's VCA group master as a plain multiplier; `1` outside a group. */
    vcaMultiplier: number;
    /** Whether the strip itself is soloed. */
    soloed?: boolean;
    /** Whether the strip is solo-safe (immune to solo-in-place gating). */
    soloSafe?: boolean;
    /** Controlling canonical VCA track id, when assigned to an active `kind === 'vca'` track. */
    vcaId?: string | null;
}>;

/**
 * A parameter a backend can be told to write.
 *
 * Every target names a **position on the strip**, never a node, so a backend
 * that realises the strip differently still answers the same command. The value
 * domain is stated per target and is always project truth; the backend applies
 * the law. Every one of these accepts any {@link AudioGraphParameterWrite}.
 */
export type AudioGraphStripParameterTarget =
    /** Stored linear amplitude, pre-clamp and pre-VCA. */
    | Readonly<{ kind: 'track-fader'; trackId: AudioGraphStripId }>
    /** −50…50. */
    | Readonly<{ kind: 'track-pan'; trackId: AudioGraphStripId }>
    /** The post-fader gate: `0` silences, `1` opens. */
    | Readonly<{ kind: 'track-mute-gate'; trackId: AudioGraphStripId }>
    /** The pre-fader gate: `0` silences, `1` opens. */
    | Readonly<{ kind: 'track-solo-gate'; trackId: AudioGraphStripId }>
    /** The direct output gate for send-audition feeders: `0` silences, `1` opens. */
    | Readonly<{ kind: 'track-direct-output-gate'; trackId: AudioGraphStripId }>
    /** Stored linear send level, clamped to `[0, 1]`. */
    | Readonly<{ kind: 'track-send-level'; trackId: AudioGraphStripId; busId: AudioGraphStripId }>
    /** Per-send solo gate for send-audition feeders: `0` silences, `1` opens. */
    | Readonly<{ kind: 'track-send-solo-gate'; trackId: AudioGraphStripId; busId: AudioGraphStripId }>
    /** Stored linear VCA gain multiplier applied post-fader to assigned strips. */
    | Readonly<{ kind: 'vca-fader'; vcaId: string }>;

/**
 * A device's own parameter, in the device's units.
 *
 * Two families answer to one shape. A built-in names its parameter, and the
 * backend maps that name onto a closed set it knows. A hosted plugin's
 * parameters are the plugin's own numeric ids, opaque to the backend and
 * spelled here as strings; the plugin resolves them when the stamp reaches the
 * block it is due on.
 *
 * Addressed by its own command ({@link AudioGraphWriteDeviceParameterCommand})
 * rather than sharing `write-parameter`, because it is not a strip position and
 * it does not accept the same writes: a backend that owns its per-device
 * smoothing lands the value at a block boundary, not at a sample offset, so
 * a value takes {@link AudioGraphStepWrite}. A no-value Hold cancels only that
 * parameter's queued tail. Keeping the commands apart makes a ramp aimed at a
 * device parameter fail to compile rather than be quietly discarded.
 */
export type AudioGraphDeviceParameterTarget = Readonly<{
    kind: 'device-parameter';
    trackId: AudioGraphStripId;
    deviceId: string;
    parameterId: string;
}>;

export type AudioGraphParameterTarget = AudioGraphStripParameterTarget | AudioGraphDeviceParameterTarget;

/**
 * A device on a strip, addressed as itself rather than through one of its
 * parameters.
 *
 * Carries no `kind`, unlike {@link AudioGraphDeviceParameterTarget}: it belongs
 * to no union, so there is nothing for a discriminant to tell it apart from.
 */
export type AudioGraphDeviceTarget = Readonly<{
    trackId: AudioGraphStripId;
    deviceId: string;
}>;

/**
 * Land `value` at `landTime`, replacing whatever was already scheduled.
 *
 * This is the lane-playback primitive, and the replacement half is the part a
 * backend cannot drop: the write path re-issues it on every scheduler tick, so
 * each tick has to *continue* the trajectory from where the parameter actually
 * is rather than compound onto a target scheduled by the previous tick. A
 * backend that appends will overrun whatever queue it keeps and strand the
 * parameter at a stale target.
 *
 * `startTime` is where the trajectory is re-anchored; `landTime` is where the
 * value arrives. Both are absolute times on the backend's own clock. A caller
 * that needs a minimum ramp span — a zero-length ramp steps, which is the
 * scheduler-grain stair-step the ramp exists to remove — has already applied it
 * to `landTime`.
 */
export type AudioGraphRampWrite = Readonly<{
    shape: 'ramp-to';
    value: number;
    startTime: number;
    landTime: number;
}>;

/**
 * Approach `value` exponentially from wherever the parameter is, with time
 * constant `timeConstantSeconds`. The shape an interactive mixer move uses:
 * it never lands exactly, which is what keeps a dragged fader from zipping.
 */
export type AudioGraphSmoothedWrite = Readonly<{
    shape: 'smoothed';
    value: number;
    time: number;
    /** τ, in seconds. The live mixer writers use 5–10 ms. */
    timeConstantSeconds: number;
}>;

/** Take `value` at `time` with no glide. */
export type AudioGraphStepWrite = Readonly<{
    shape: 'step';
    value: number;
    time: number;
}>;

/**
 * Hold the parameter wherever it is and drop every pending event.
 *
 * Transport stop, so a ramp scheduled toward a compensated future time does not
 * keep gliding after playback ends. Carries no value by construction — a hold
 * that named a value would be a write, and would jump.
 */
export type AudioGraphHoldWrite = Readonly<{
    shape: 'hold';
    time: number;
}>;

export type AudioGraphParameterWrite =
    AudioGraphRampWrite | AudioGraphSmoothedWrite | AudioGraphStepWrite | AudioGraphHoldWrite;
