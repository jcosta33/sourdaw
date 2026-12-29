import { type EngineTone } from './describeEngineIndicator';

/** A browser mostly wakes its context within this, so the bar keeps its word rather than blink. */
const QUIET_MS = 300;
/** How long a context that has not been heard in this roll counts as starting rather than stuck. */
const WAKE_LIMIT_MS = 3_000;
/** How long the native engine may still read as stopped after it takes over from Web Audio. */
const TAKEOVER_MS = 1_500;

/** What the bar and the card show of the engine: the lamp's tone, the word and the sentence. */
type ShownEngine = { tone: EngineTone; word: string; help: string | null };

type EngineMoment = {
    /** What the engine's state says right now. */
    indicator: ShownEngine;
    /** `null` while Web Audio is what a person hears; `running` is `null` before the first reading. */
    native: { running: boolean | null } | null;
    webAudioState: AudioContextState;
    isPlaying: boolean;
};

type EngineHold = (moment: EngineMoment, now: number) => ShownEngine;

const STARTING: ShownEngine = { tone: 'muted', word: 'Audio starting', help: null };

/**
 * Reads a native engine that has just taken over from Web Audio, and is not running yet, as starting. One that
 * is already heard on the first reading was not seen taking over, so it reads as it is.
 */
function createTakeoverHold(): EngineHold {
    let webAudioWasHeard = false;
    let takenOverAt: number | null = null;
    let hasRun = false;

    return ({ indicator, native }, now) => {
        if (native === null) {
            webAudioWasHeard = true;
            takenOverAt = null;
            hasRun = false;
            return indicator;
        }
        if (webAudioWasHeard) {
            webAudioWasHeard = false;
            takenOverAt = now;
        }
        hasRun ||= native.running === true;
        const justTookOver = takenOverAt !== null && now - takenOverAt < TAKEOVER_MS;
        if (native.running === false && !hasRun && justTookOver) {
            return STARTING;
        }
        return indicator;
    };
}

/** Gives a suspended context time to wake after Play before the bar calls it suspended. */
function createWakeHold(): EngineHold {
    let shown = STARTING;
    let waitingSince: number | null = null;
    let heardThisRoll = false;

    return ({ indicator, native, webAudioState, isPlaying }, now) => {
        const webAudioIsHeard = native === null;
        if (!isPlaying) {
            heardThisRoll = false;
        } else if (webAudioIsHeard && webAudioState === 'running') {
            heardThisRoll = true;
        }

        if (!webAudioIsHeard || !isPlaying || webAudioState !== 'suspended') {
            waitingSince = null;
            shown = indicator;
            return shown;
        }

        waitingSince ??= now;
        const waited = now - waitingSince;
        if (waited < QUIET_MS) {
            return shown;
        }
        const stillStarting = !heardThisRoll && waited < WAKE_LIMIT_MS;
        shown = stillStarting ? STARTING : indicator;
        return shown;
    };
}

/**
 * Holds back the states that pass on their own, so that the bar does not report a fault for them. It only
 * delays what is shown: the tooltip keeps saying the state as it is.
 */
export function createEngineWordHold(): EngineHold {
    const holdTakeover = createTakeoverHold();
    const holdWake = createWakeHold();

    return (moment, now) => holdWake({ ...moment, indicator: holdTakeover(moment, now) }, now);
}
