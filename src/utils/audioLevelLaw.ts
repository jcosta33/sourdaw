/**
 * Level laws: the shared dB ↔ linear-gain conversion, the fader ceiling, and
 * the send-control taper.
 *
 * Two distinct things are easy to conflate here:
 *
 * - **Stored level** (`Send.level`, `Track.gain`) is, and stays, a **linear
 *   amplitude multiplier** — it is wire format written into project truth and
 *   handed straight to `GainNode.gain`. Nothing in this module changes what a
 *   stored value means, so existing projects render bit-identically; a
 *   project saved with `gain: 0.8` keeps `0.8`, and only what a control
 *   *displays* for that value can change.
 * - **Control position** is what a slider reports (0–100). Mapping that
 *   position linearly onto gain spends half the travel between −6 dB and 0 dB,
 *   while the entire useful bottom of a send (−60 dB … −20 dB) is crushed into
 *   the last three steps. The taper below spends the travel evenly in
 *   **decibels** instead, which is what a first-class mixer does.
 *
 * Pan appears here only as a unit conversion (`toStereoPan` /
 * `fromStereoPan`). `StereoPannerNode` — used by both the live strip and the
 * offline strip — already implements the constant-power law in the Web Audio
 * spec's own rendering algorithm; converting this app's −50…+50 pan scale onto
 * the node's −1…+1 input is not a pan law, and replacing it with a hand-rolled
 * cos/sin pair would double-apply the taper and re-image every existing mix.
 */

/** Control travel below unity, in decibels. −60 dB is effectively silent. */
export const SEND_MIN_DB = -60;

/** Linear amplitude gain for a level in decibels. `dbToGain(0) === 1`. */
export function dbToGain(db: number): number {
    return 10 ** (db / 20);
}

/**
 * Decibels for a linear amplitude gain. Zero (and anything below it) has no
 * finite dB value, so it reports `-Infinity` rather than `NaN`.
 */
export function gainToDb(gain: number): number {
    if (gain <= 0) {
        return Number.NEGATIVE_INFINITY;
    }
    return 20 * Math.log10(gain);
}

export type FaderValueScale = 'linear' | 'gain' | 'decibels';

const FADER_UNITY_TRAVEL = 0.7;

function finiteRange(min: number, max: number): boolean {
    return Number.isFinite(min) && Number.isFinite(max) && max > min;
}

function toFaderDomainValue(value: number, scale: FaderValueScale): number {
    return scale === 'decibels' ? dbToGain(value) : value;
}

function fromFaderDomainValue(value: number, scale: FaderValueScale): number {
    if (scale !== 'decibels') {
        return value;
    }
    const db = gainToDb(value);
    return Math.abs(db) < 1e-12 ? 0 : db;
}

function faderCurveExponent(min: number, max: number, scale: FaderValueScale): number | null {
    if (scale === 'linear') {
        return null;
    }
    const unity = scale === 'gain' ? 1 : dbToGain(0);
    const unityFraction = (unity - min) / (max - min);
    if (!(unityFraction > 0 && unityFraction < 1)) {
        return null;
    }
    return Math.log(unityFraction) / Math.log(FADER_UNITY_TRAVEL);
}

/** Position a fader value on a normalized 0–1 travel. Audio scales put unity at 70%. */
export function faderValueToPosition(
    value: number,
    min: number,
    max: number,
    scale: FaderValueScale = 'linear'
): number {
    if (!finiteRange(min, max)) {
        return 0;
    }
    const lower = toFaderDomainValue(min, scale);
    const upper = toFaderDomainValue(max, scale);
    const domainValue = toFaderDomainValue(value, scale);
    if (!Number.isFinite(lower) || !Number.isFinite(upper) || !(upper > lower)) {
        return 0;
    }
    if (Number.isNaN(domainValue)) {
        return 0;
    }
    const normalizedValue = Math.max(0, Math.min(1, (domainValue - lower) / (upper - lower)));
    const exponent = faderCurveExponent(lower, upper, scale);
    return exponent === null ? normalizedValue : normalizedValue ** (1 / exponent);
}

/** Inverse of {@link faderValueToPosition}; raw callback and stored values keep their original units. */
export function faderPositionToValue(
    position: number,
    min: number,
    max: number,
    scale: FaderValueScale = 'linear'
): number {
    if (!finiteRange(min, max)) {
        return Number.isFinite(min) ? min : 0;
    }
    const lower = toFaderDomainValue(min, scale);
    const upper = toFaderDomainValue(max, scale);
    if (!Number.isFinite(lower) || !Number.isFinite(upper) || !(upper > lower)) {
        return min;
    }
    const normalizedPosition = Number.isFinite(position) ? Math.max(0, Math.min(1, position)) : 0;
    if (normalizedPosition === 0) {
        return min;
    }
    if (normalizedPosition === 1) {
        return max;
    }
    const exponent = faderCurveExponent(lower, upper, scale);
    const normalizedValue = exponent === null ? normalizedPosition : normalizedPosition ** exponent;
    return fromFaderDomainValue(lower + normalizedValue * (upper - lower), scale);
}

/**
 * How a dB readout renders its digits. The *law* — the conversion and the
 * `-∞` branch — never varies; only the presentation does.
 */
export type GainDbFormat = {
    /** Digits after the decimal point. Defaults to one. */
    fractionDigits?: number;
    /**
     * Drop trailing zeros, so a whole number reads as prose (`0 dB`) rather
     * than as a meter (`0.00 dB`). Defaults to `false`: a mixer readout wants
     * the fixed width so the number does not jitter as the fader moves, while
     * a sentence wants the short form.
     */
    trimTrailingZeros?: boolean;
};

/**
 * The shared fader dB readout: `-∞` at silence, one decimal everywhere else.
 * Every fader-style dB readout in the mixer (track strip, master strip)
 * formats through here rather than through its own arithmetic.
 *
 * The AI confirmation prose formats through here too, at two trimmed
 * decimals. A confirmation sentence that disagrees with the strip the user is
 * about to look at is worse than no sentence.
 */
export function formatGainDb(gain: number, format: GainDbFormat = {}): string {
    return formatDecibels(gainToDb(gain), format);
}

/**
 * The same readout for a figure that is already in decibels — a relative
 * change a command asked for, say, which has no linear amplitude behind it to
 * convert.
 */
export function formatDecibels(db: number, format: GainDbFormat = {}): string {
    const { fractionDigits = 1, trimTrailingZeros = false } = format;
    if (!Number.isFinite(db)) {
        return '-∞';
    }
    const fixed = db.toFixed(fractionDigits);
    return trimTrailingZeros ? String(Number(fixed)) : fixed;
}

/**
 * Headroom a fader allows above unity, in decibels. Every shipping DAW allows
 * some: Ableton Live and Logic stop at +6 dB, Pro Tools and Reaper go further,
 * to +12 dB. Sourdaw follows the conservative end of that convention.
 */
export const FADER_HEADROOM_DB = 6;

/**
 * The fader ceiling, as a linear amplitude multiplier: `+{@link
 * FADER_HEADROOM_DB} dB` of headroom above unity, not unity itself — a track
 * fader can produce make-up gain, the same as the reference DAWs above.
 *
 * This is a **product invariant, not an implementation detail** — every writer
 * of a track's fader gain must apply it, or a value the fader itself cannot
 * produce reaches the output. {@link clampFaderGain} is the shared law both
 * runtimes route through, including gain *automation*, which writes the
 * AudioParam directly and would otherwise escape the offline clamp.
 */
export const FADER_MAX_GAIN = dbToGain(FADER_HEADROOM_DB);

/**
 * {@link FADER_MAX_GAIN} as the decimal an LLM-facing schema advertises.
 *
 * A tool description that names a ceiling is a *contract with the model*, and
 * the model will not ask for a value it has been told is out of range. Every
 * such description therefore derives its number from here rather than typing
 * one.
 *
 * Three decimals, rounded down by truncation of the trailing digits, so the
 * advertised value is always one the acceptor honours.
 */
export const FADER_MAX_GAIN_LABEL = (Math.floor(FADER_MAX_GAIN * 1000) / 1000).toFixed(3);

/**
 * The range clause every fader-gain tool schema advertises, stating the real
 * contract rather than a ceiling of unity: the top of the travel, where unity
 * sits inside it, and the default a new track carries.
 */
export const FADER_GAIN_RANGE_DESCRIPTION = `0.0 to about ${FADER_MAX_GAIN_LABEL} (1.0 = unity, 0.8 = default)`;

/**
 * Clamp a linear amplitude to the fader's range, `[0, {@link FADER_MAX_GAIN}]`.
 * The floor is a hard 0 — negative amplitude is a phase inversion, never a
 * level — and the ceiling is the fader's headroom, not unity.
 */
export function clampFaderGain(gain: number): number {
    if (!(gain > 0)) {
        return 0;
    }
    return Math.min(FADER_MAX_GAIN, gain);
}

/**
 * Ceiling of a clip's own gain trim, as a linear amplitude multiplier: `+6 dB`
 * of make-up on the clip before the track fader sees it. `clampClipGain` and
 * every acceptor that advertises the clip ceiling read this one constant — a
 * schema that promised a ceiling the writer clamps below would hand the caller
 * a confirmation for a level it never stored.
 */
export const CLIP_MAX_GAIN = 2;

/**
 * The window one level control admits, stated in decibels.
 *
 * Levels are *stored* as linear amplitude, but a musician — and a planner
 * speaking for one — thinks in decibels: "bring the vocal down 2 dB", not
 * "multiply its amplitude by 0.794". A law is the bridge. It is deliberately
 * the same shape for every control so a caller states which control it is
 * writing rather than restating that control's arithmetic.
 *
 * `unity` is pinned at `1` rather than derived: every level in this app
 * references unity gain, and a law that could claim another reference would let
 * "0 dB" mean two things.
 */
export type LevelLaw = {
    /** Quietest level the control admits, in decibels. */
    floorDb: number;
    /** Loudest level the control admits, in decibels. */
    ceilingDb: number;
    /** The linear amplitude `0 dB` names. */
    unity: 1;
};

/**
 * Track and master faders. The ceiling is the fader's own headroom; the floor
 * is {@link SEND_MIN_DB}, because the fader control itself has no dB floor —
 * its travel curves continuously from hard `0` (true silence) to the headroom
 * ceiling, so every representable amplitude remains reachable. Below −60 dB a fader is inaudible under any programme
 * material, so a dB request past it is a mistake worth reporting rather than a
 * level worth storing; asking for silence stays available through the linear
 * form, which is what a fader dragged to the bottom writes.
 */
export const TRACK_FADER_LAW: LevelLaw = { floorDb: SEND_MIN_DB, ceilingDb: FADER_HEADROOM_DB, unity: 1 };

/** Clip gain trim: the same floor as a fader, {@link CLIP_MAX_GAIN} as its ceiling. */
export const CLIP_GAIN_LAW: LevelLaw = { floorDb: SEND_MIN_DB, ceilingDb: gainToDb(CLIP_MAX_GAIN), unity: 1 };

/**
 * Send levels. A send stops at unity — it taps a copy of the signal, it does
 * not amplify it — and bottoms out at {@link SEND_MIN_DB}, the bottom of the
 * send control's own travel.
 */
export const SEND_LEVEL_LAW: LevelLaw = { floorDb: SEND_MIN_DB, ceilingDb: 0, unity: 1 };

/**
 * How a caller asked for a level: as the stored linear amplitude, as an
 * absolute level in decibels, or as a change relative to where the level is now.
 */
export type LevelArgument = { linear: number } | { absoluteDb: number } | { deltaDb: number };

/** Either the linear amplitude to store, or why the request cannot be honoured. */
export type LevelResolution = { ok: true; linear: number } | { ok: false; reason: string };

/**
 * What a handler's `validate` decided about a level request, with the reason a batch
 * can report. `reason` is the level law's own text, and `null` when a guard (a
 * stale expectation, a missing target) refused, which keeps the generic conflict text.
 */
export type LevelAssessment = { admitted: true } | { admitted: false; reason: string | null };

export const ADMITTED: LevelAssessment = { admitted: true };

/** Refused by a guard in front of the level law, so a batch reports no level reason. */
export const REFUSED_BY_GUARD: LevelAssessment = { admitted: false, reason: null };

/** The assessment of a request that reached the level law. */
export function assessLevelResolution(resolution: LevelResolution): LevelAssessment {
    return resolution.ok ? ADMITTED : { admitted: false, reason: resolution.reason };
}

function describeDb(db: number): string {
    return `${db.toFixed(1)} dB`;
}

const MAX_REFUSAL_FRACTION_DIGITS = 3;

/** Which way a bound limits a level: a ceiling (1) refuses above it, a floor (-1) refuses below. */
type BoundSide = 1 | -1;

/** The bound moved toward the side the control admits, at `digits` decimals. */
function roundTowardAdmitted(bound: number, digits: number, side: BoundSide): number {
    const nearest = Number(bound.toFixed(digits));
    if ((nearest - bound) * side <= 0) {
        return nearest;
    }
    const scale = 10 ** digits;
    return (side === 1 ? Math.floor(bound * scale) : Math.ceil(bound * scale)) / scale;
}

/**
 * A bound as it is shown: rounded toward what the control admits, at the fewest decimals (1 to 3)
 * that move it by less than a thousandth of a decibel. A refused value is beyond the true bound,
 * which is at or beyond the shown one, so a printed refused value never reads at or inside the
 * shown bound. When three decimals cannot put it beyond, the refusal says the level is just above
 * or below instead.
 */
function showBound(bound: number, side: BoundSide): { value: number; text: string } {
    for (let digits = 1; digits < MAX_REFUSAL_FRACTION_DIGITS; digits++) {
        const value = roundTowardAdmitted(bound, digits, side);
        if (Math.abs(bound - value) < 0.001) {
            return { value, text: `${value.toFixed(digits)} dB` };
        }
    }
    const value = roundTowardAdmitted(bound, MAX_REFUSAL_FRACTION_DIGITS, side);
    return { value, text: `${value.toFixed(MAX_REFUSAL_FRACTION_DIGITS)} dB` };
}

/**
 * A refused value at the fewest decimals (1 to 3) at which it reads strictly beyond the shown
 * bound, so a level just past a bound never reads as equal to it. `null` when even three decimals
 * cannot put it beyond.
 */
function describeValueBeyondDb(db: number, shownBound: number, side: BoundSide): string | null {
    for (let digits = 1; digits <= MAX_REFUSAL_FRACTION_DIGITS; digits++) {
        const value = db.toFixed(digits);
        if ((Number(value) - shownBound) * side > 0) {
            return `${value} dB`;
        }
    }
    return null;
}

function describeFloorRefusal(db: number, floorDb: number): string {
    const bound = showBound(floorDb, -1);
    const value = describeValueBeyondDb(db, bound.value, -1);
    if (value === null) {
        return `A level just below this control's floor of ${bound.text}.`;
    }
    return `${value} is below this control's floor of ${bound.text}.`;
}

function describeCeilingRefusal(db: number, ceilingDb: number): string {
    const bound = showBound(ceilingDb, 1);
    const value = describeValueBeyondDb(db, bound.value, 1);
    if (value === null) {
        return `A level just above this control's ceiling of ${bound.text}.`;
    }
    return `${value} is above this control's ceiling of ${bound.text}.`;
}

/** Why a linear level above its control's maximum is refused: it is above the ceiling, named at the decimals that keep the two apart. */
export function describeLinearCeilingRefusal(linear: number, law: LevelLaw): string {
    return describeCeilingRefusal(gainToDb(linear), law.ceilingDb);
}

function admitDb(db: number, law: LevelLaw): LevelResolution {
    if (!Number.isFinite(db)) {
        return { ok: false, reason: 'A level in decibels must be a finite number.' };
    }
    if (db < law.floorDb) {
        return { ok: false, reason: describeFloorRefusal(db, law.floorDb) };
    }
    if (db > law.ceilingDb) {
        return { ok: false, reason: describeCeilingRefusal(db, law.ceilingDb) };
    }
    return { ok: true, linear: dbToGain(db) };
}

/**
 * The linear amplitude a level request resolves to under one control's law.
 *
 * The linear form passes through untouched: it is already the stored
 * representation, and the writer that receives it applies the same clamp it has
 * always applied, so routing an existing linear caller through here cannot move
 * what it stores. Only the decibel forms are judged against the law, because
 * only they are new — and a rejected request must leave the store alone rather
 * than land on the nearest legal value, since a planner that asked for +12 dB
 * on a fader needs to learn the ceiling, not to silently get +6 dB.
 *
 * A relative change needs somewhere to start. A level already at silence has no
 * finite decibel value, so `deltaDb` against it is not a small edit but an
 * unanswerable question, and it is refused by name rather than treated as a
 * change from the floor.
 */
export function resolveLevelArgument(argument: LevelArgument, current: number, law: LevelLaw): LevelResolution {
    if ('linear' in argument) {
        if (!Number.isFinite(argument.linear)) {
            return { ok: false, reason: 'A linear level must be a finite number.' };
        }
        return { ok: true, linear: argument.linear };
    }
    if ('absoluteDb' in argument) {
        return admitDb(argument.absoluteDb, law);
    }
    if (!Number.isFinite(argument.deltaDb)) {
        return { ok: false, reason: 'A relative level change must be a finite number of decibels.' };
    }
    const currentDb = gainToDb(current);
    if (!Number.isFinite(currentDb)) {
        return {
            ok: false,
            reason: 'The current level is silent, so there is no level to change relative to; ask for an absolute level in decibels instead.',
        };
    }
    const resolved = admitDb(currentDb + argument.deltaDb, law);
    if (!resolved.ok) {
        return {
            ok: false,
            reason: `A change of ${describeDb(argument.deltaDb)} from ${describeDb(currentDb)} lands out of range: ${resolved.reason}`,
        };
    }
    if (argument.deltaDb === 0) {
        return { ok: true, linear: current };
    }
    return resolved;
}

/**
 * The decibel ceiling of a lane bounded at `maxValue`.
 *
 * A bound at the fader maximum states its ceiling as the fader headroom
 * itself: `FADER_MAX_GAIN` is defined as `dbToGain(FADER_HEADROOM_DB)`, and
 * re-deriving the figure through `gainToDb` loses a step of binary precision
 * (`5.999999999999998`), which refused the +6 dB the fader's own travel
 * offers. `TRACK_FADER_LAW` states this same ceiling exactly.
 */
function laneCeilingDb(maxValue: number): number {
    if (maxValue === FADER_MAX_GAIN) {
        return FADER_HEADROOM_DB;
    }
    return maxValue > 0 ? gainToDb(maxValue) : SEND_MIN_DB;
}

/**
 * The law a linear-amplitude gain automation lane draws under.
 *
 * A lane carries its own bounds, and a gain lane written before the fader
 * widened carries narrower ones than a lane written after, so the window is
 * read off the lane rather than assumed. A bound at or below zero has no finite
 * decibel value; it reports the shared floor, because a lane that reaches true
 * silence is unbounded below in decibels and a caller needs a number it can act
 * on.
 */
export function gainLaneLevelLaw(bounds: { minValue: number; maxValue: number }): LevelLaw {
    return {
        floorDb: bounds.minValue > 0 ? gainToDb(bounds.minValue) : SEND_MIN_DB,
        ceilingDb: laneCeilingDb(bounds.maxValue),
        unity: 1,
    };
}

/**
 * How a caller-facing schema states one control's decibel window.
 *
 * A tool description that names a bound is a contract with the model, and the
 * model will not ask for a value it has been told is out of range — so the
 * sentence is derived from the law rather than typed beside it, where the two
 * could drift.
 */
export function describeLevelLawDb(law: LevelLaw): string {
    const round = (db: number): string => String(Number(db.toFixed(1)));
    return `${round(law.floorDb)} dB (floor) to ${round(law.ceilingDb)} dB (ceiling); 0 dB is unity`;
}

/**
 * The linear amplitude one command payload's level fields resolve to.
 *
 * A payload states its level exactly once. Stating it twice is a contradiction
 * rather than a preference between two numbers, so it is refused instead of
 * settled by a precedence rule the caller cannot see; stating it not at all
 * leaves nothing to write.
 */
export function resolveLevelFields(
    fields: { linear?: number; absoluteDb?: number; deltaDb?: number },
    current: number,
    law: LevelLaw
): LevelResolution {
    const stated: LevelArgument[] = [];
    if (fields.linear !== undefined) {
        stated.push({ linear: fields.linear });
    }
    if (fields.absoluteDb !== undefined) {
        stated.push({ absoluteDb: fields.absoluteDb });
    }
    if (fields.deltaDb !== undefined) {
        stated.push({ deltaDb: fields.deltaDb });
    }
    const [argument] = stated;
    if (argument === undefined || stated.length > 1) {
        return {
            ok: false,
            reason: 'State the level exactly once: a linear amplitude, an absolute level in decibels, or a relative change in decibels.',
        };
    }
    return resolveLevelArgument(argument, current, law);
}

/**
 * The decibel figure a stored linear level reads as, or `null` when it has
 * none.
 *
 * Silence is the reason for the `null`: {@link gainToDb} answers `-Infinity`
 * for a level of zero, which is a real answer about the level but not a
 * number a reader can print, compare, or send over a wire. Reporting it as a
 * very low decibel figure instead would claim the level is audible.
 */
export function toLevelDb(linear: number): number | null {
    const db = gainToDb(linear);
    return Number.isFinite(db) ? db : null;
}

/**
 * The linear level a send payload asks for, whichever form it used.
 *
 * Every send level — on the command, in a planner projection, in a state
 * guard — answers to one law, so the conversion lives in one place rather
 * than being restated at each site that has to predict what a send write
 * lands on.
 */
export function resolveSendLevelFields(
    fields: { level?: number; levelDb?: number; deltaDb?: number },
    current: number
): LevelResolution {
    return resolveLevelFields(
        { linear: fields.level, absoluteDb: fields.levelDb, deltaDb: fields.deltaDb },
        current,
        SEND_LEVEL_LAW
    );
}

export const METRONOME_LEVEL_LAW: LevelLaw = { floorDb: SEND_MIN_DB, ceilingDb: 0, unity: 1 };

/**
 * Maps a 0–100 send-control position onto the stored linear send level.
 *
 * Position 100 is unity (0 dB), position 0 is true silence, and everything
 * between is linear in dB across {@link SEND_MIN_DB}. Position 0 returns a
 * hard 0 rather than `dbToGain(-60)` so a closed send is actually closed —
 * `removeSend` semantics in the matrix key off `level > 0`.
 */
export function sendPositionToLevel(position: number): number {
    const clamped = Math.max(0, Math.min(100, position));
    if (clamped <= 0) {
        return 0;
    }
    return dbToGain(SEND_MIN_DB * (1 - clamped / 100));
}

/**
 * Inverse of {@link sendPositionToLevel}: the control position that displays a
 * stored linear send level. Levels above unity (which no control can produce,
 * but an imported project may carry) pin the control at the top rather than
 * running it off the end.
 */
export function levelToSendPosition(level: number): number {
    if (level <= 0) {
        return 0;
    }
    const db = gainToDb(level);
    const position = 100 * (1 - db / SEND_MIN_DB);
    return Math.max(0, Math.min(100, position));
}

/**
 * Top of the app's stored pan scale: control and stored pan positions run
 * −50 (full left) through 0 (center) to +50 (full right). `StereoPannerNode`
 * takes −1…+1, so every strip converts through {@link toStereoPan} /
 * {@link fromStereoPan} rather than restating the ratio — the live strip and
 * the offline strip must convert identically or a render re-images the mix.
 */
export const PAN_SCALE_MAX = 50;

/** Supported project-wide pan laws, in decibels at center relative to hard pan. */
export const PAN_LAW_OPTIONS = [0, -3, -4.5, -6] as const;

export type PanLawDb = (typeof PAN_LAW_OPTIONS)[number];

/** Default constant-power stereo pan law matching Web Audio's `StereoPannerNode`. */
export const DEFAULT_PAN_LAW_DB: PanLawDb = -3;

/** Exponential glide time constant (seconds) for live pan law switches. */
export const PAN_LAW_GLIDE_TIME_CONSTANT_SECONDS = 0.005;

/** Type guard matching exact supported pan law values (`0`, `-3`, `-4.5`, `-6`). */
export function isPanLawDb(value: unknown): value is PanLawDb {
    return typeof value === 'number' && (value === 0 || value === -3 || value === -4.5 || value === -6);
}

/** Normalize an untrusted pan law value to a supported `PanLawDb`, collapsing `-0` to `0`. */
export function normalizePanLawDb(value: unknown): PanLawDb {
    if (!isPanLawDb(value)) {
        return DEFAULT_PAN_LAW_DB;
    }
    return value === 0 ? 0 : value;
}

/**
 * Multiplicative compensation gain applied after `StereoPannerNode` (whose
 * stereo-input baseline is −3 dB at center) to realize `panLawDb`.
 *
 * Returns `1` for `-3` dB or hard-panned positions (`|pan| >= 1`), and
 * `dbToGain((panLawDb - (-3)) * cos(pan * π / 2))` otherwise.
 */
export function panLawCompensationGain(pan: number, panLawDb: PanLawDb): number {
    if (panLawDb === DEFAULT_PAN_LAW_DB) {
        return 1;
    }
    const clampedPan = Number.isFinite(pan) ? Math.max(-1, Math.min(1, pan)) : 0;
    if (Math.abs(clampedPan) >= 1) {
        return 1;
    }
    const centerDeltaDb = panLawDb - DEFAULT_PAN_LAW_DB;
    return dbToGain(centerDeltaDb * Math.cos(clampedPan * (Math.PI / 2)));
}

/**
 * Combined 2x2 stereo-input pan matrix `[lToL, rToL, lToR, rToR]` for `pan` in
 * `[-1, 1]` under `panLawDb`, matching W3C `StereoPannerNode` stereo-input
 * gains scaled by {@link panLawCompensationGain}.
 */
export function panLawStereoGains(pan: number, panLawDb: PanLawDb): readonly [number, number, number, number] {
    const clampedPan = Number.isFinite(pan) ? Math.max(-1, Math.min(1, pan)) : 0;
    let base: readonly [number, number, number, number];
    if (clampedPan === 0) {
        base = [1, 0, 0, 1];
    } else if (clampedPan < 0) {
        const angle = (clampedPan + 1) * (Math.PI / 2);
        base = [1, Math.cos(angle), 0, Math.sin(angle)];
    } else {
        const angle = clampedPan * (Math.PI / 2);
        base = [Math.cos(angle), 0, Math.sin(angle), 1];
    }
    const scale = panLawCompensationGain(clampedPan, panLawDb);
    if (scale === 1) {
        return base;
    }
    return [base[0] * scale, base[1] * scale, base[2] * scale, base[3] * scale];
}

/**
 * Convert a stored pan position (±{@link PAN_SCALE_MAX}) onto the −1…+1 input
 * a `StereoPannerNode` takes. Unit conversion only — the node applies the
 * constant-power pan law itself.
 */
export function toStereoPan(lanePan: number): number {
    return Math.max(-1, Math.min(1, lanePan / PAN_SCALE_MAX));
}

/**
 * Make `node` — the node that feeds a strip's `StereoPannerNode` — present the
 * panner a two-channel signal even when its sources are mono.
 *
 * A `StereoPannerNode` picks its law by input channel count: one channel gets
 * the mono equal-power law (−3.01 dB at centre), two channels get the stereo
 * law (identity at centre). The native engine plays a mono source to both
 * outputs and then applies the stereo law, so a mono clip is unity at centre
 * there. Forcing the feeding node to an explicit two-channel `speakers` mix
 * up-mixes mono to dual-mono (L = R = s) before the panner, so Web Audio
 * applies the same law and a mono clip renders at the same level in both
 * engines. Stereo sources pass through unchanged.
 */
export function configureDualMonoPannerInput(node: AudioNode): void {
    node.channelCount = 2;
    node.channelCountMode = 'explicit';
    node.channelInterpretation = 'speakers';
}

/**
 * Inverse of {@link toStereoPan}: the stored pan position a node's −1…+1 pan
 * value represents. Clamped to ±{@link PAN_SCALE_MAX} so an out-of-range node
 * value (an imported project, a stray automation write) cannot pin a control
 * past its travel.
 */
export function fromStereoPan(nodePan: number): number {
    return Math.max(-PAN_SCALE_MAX, Math.min(PAN_SCALE_MAX, nodePan * PAN_SCALE_MAX));
}

/**
 * Floor of every level *display*: a value at or below −60 dB renders as the
 * meter's empty state rather than as an ever-smaller number.
 *
 * Deliberately not `SEND_MIN_DB`, even though the two agree today. That
 * constant is a *stored-level* law — the bottom of a send control's travel in
 * dB — while this one only says how far down a readout bothers to draw. A
 * wider meter could move this floor without touching what a closed send
 * stores, and merging them would silently make that impossible.
 */
export const METER_FLOOR_DB = -60;

/**
 * A measured level as a meter's figure, without its unit: `-∞` at or below {@link METER_FLOOR_DB}, and
 * `+∞` for the infinite sample of a blown-up signal.
 */
export function formatMeterDb(db: number): string {
    if (db === Number.POSITIVE_INFINITY) {
        return '+∞';
    }
    return formatDecibels(db <= METER_FLOOR_DB ? Number.NEGATIVE_INFINITY : db);
}

/** A level meter's colour turns from safe to hot above this level. */
export const METER_HOT_DB = -12;

/** A level meter's colour turns to clip above this level. */
export const METER_CLIP_DB = -3;

/**
 * EBU R 128 broadcast loudness target, also the common streaming delivery
 * level. The export normalizer aims here, the LUFS meter's over-target color
 * fires against it, and a reference-mix analysis defaults to it — one number,
 * so the meter does not flag a level the exporter just produced.
 */
export const R128_TARGET_LUFS = -14;

/** EBU R 128 recommends −1 dBTP true peak for lossy delivery. */
export const R128_CEILING_DB_TP = -1;

/**
 * Travel of every device-level gain trim — the input/output gain knobs and the
 * clamp their persisted patch values pass through on hydration. The devices
 * that carry one (Gluten, Bacteria, Proof today) all stop at ±24 dB: far
 * enough to rescue a quiet or hot source, narrow enough that a slip cannot
 * take a mix fully out. A panel knob and the hydrate clamp that disagrees
 * with it would let a stored value a control cannot reach reappear on reload,
 * so both read this pair.
 */
export const GAIN_TRIM_DB = { min: -24, max: 24 } as const;
