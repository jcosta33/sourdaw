import { LOOP_MODULO_NOISE_TOLERANCE } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type FrozenMidiTakeSource } from './isFrozenMidiTakeSource';

/**
 * The comp fragment a frozen take sounds through: the resolved clip live comp
 * playback reads the take's media with, its start, end and loop.
 */
export type FrozenMidiTakeFragment = {
    readonly startBeat: number;
    readonly endBeat: number;
    readonly loopEnabled?: boolean;
    readonly loopLength?: number;
};

export type FrozenMidiTakeRepeat = {
    /**
     * The repeat's position in its fragment, counted from the fragment start.
     * A reader rolls a note's chance on the take's own occurrence count, which
     * live comp playback takes as the fragment's source occurrence offset plus
     * this position.
     */
    readonly absoluteOccurrenceIndex: number;
    /** The fragment start plus whole loop lengths: where live restarts the fragment's loop. */
    readonly startBeat: number;
    /** The next repeat's start, or the fragment end. */
    readonly endBeat: number;
    /** Every source beat the repeat reads at its own phase maps through it: `sourceEntryBeat + beat - passHeadBeat`. */
    readonly passHeadBeat: number;
    /** The loop length, or the whole fragment when it does not loop. */
    readonly strideBeats: number;
    /** Whether the fragment loops, so the repeat folds the material before its read into its tail as live does. */
    readonly loops: boolean;
};

function fragmentLoop(fragment: FrozenMidiTakeFragment) {
    const expansion = projectClipLoopExpansion({
        clipDurationBeats: fragment.endBeat - fragment.startBeat,
        configuredLoopLengthBeats: fragment.loopLength,
        loopEnabled: fragment.loopEnabled ?? false,
    });
    if (
        fragment.loopEnabled &&
        expansion.iterationCount > 1 &&
        fragment.endBeat - (fragment.startBeat + (expansion.iterationCount - 1) * expansion.loopLengthBeats) <=
            LOOP_MODULO_NOISE_TOLERANCE
    ) {
        return { ...expansion, iterationCount: expansion.iterationCount - 1 };
    }
    return expansion;
}

function repeatOf(
    source: FrozenMidiTakeSource,
    fragment: FrozenMidiTakeFragment,
    { iterationCount, loopLengthBeats }: { iterationCount: number; loopLengthBeats: number },
    absoluteOccurrenceIndex: number
): FrozenMidiTakeRepeat {
    const startBeat = fragment.startBeat + absoluteOccurrenceIndex * loopLengthBeats;
    let endBeat = Math.min(fragment.endBeat, startBeat + loopLengthBeats);
    if (
        absoluteOccurrenceIndex === iterationCount - 1 &&
        Math.abs(fragment.endBeat - endBeat) <= LOOP_MODULO_NOISE_TOLERANCE
    ) {
        endBeat = fragment.endBeat;
    }
    return {
        absoluteOccurrenceIndex,
        startBeat,
        endBeat,
        passHeadBeat: source.phaseHeadBeat + absoluteOccurrenceIndex * loopLengthBeats,
        strideBeats: loopLengthBeats,
        loops: fragment.loopEnabled === true,
    };
}

/**
 * The repeats of a frozen take in its fragment, as live comp playback plays a
 * pass take's media: from the fragment start, reading the media at the
 * fragment start's own offset, restarting every loop length when the fragment
 * loops and reading straight through when it does not.
 */
export function frozenMidiTakeRepeat(
    source: FrozenMidiTakeSource,
    fragment: FrozenMidiTakeFragment,
    absoluteOccurrenceIndex: number
): FrozenMidiTakeRepeat {
    return repeatOf(source, fragment, fragmentLoop(fragment), absoluteOccurrenceIndex);
}

/** Every repeat that ends after `fromBeat` and starts before `toBeat`, in order. */
export function frozenMidiTakeRepeats(
    source: FrozenMidiTakeSource,
    fragment: FrozenMidiTakeFragment,
    fromBeat: number,
    toBeat: number
): FrozenMidiTakeRepeat[] {
    const { iterationCount, loopLengthBeats } = fragmentLoop(fragment);
    const first = Math.max(0, Math.floor((fromBeat - fragment.startBeat) / loopLengthBeats));
    const last = Math.min(iterationCount, Math.ceil((toBeat - fragment.startBeat) / loopLengthBeats));
    const repeats: FrozenMidiTakeRepeat[] = [];
    for (let absoluteOccurrenceIndex = first; absoluteOccurrenceIndex < last; absoluteOccurrenceIndex++) {
        repeats.push(repeatOf(source, fragment, { iterationCount, loopLengthBeats }, absoluteOccurrenceIndex));
    }
    return repeats;
}

/** The repeat sounding at `beat`, or null outside the fragment. */
export function frozenMidiTakeRepeatAt(
    source: FrozenMidiTakeSource,
    fragment: FrozenMidiTakeFragment,
    beat: number
): FrozenMidiTakeRepeat | null {
    if (beat < fragment.startBeat || beat >= fragment.endBeat) {
        return null;
    }
    const { iterationCount, loopLengthBeats } = fragmentLoop(fragment);
    const index = Math.min(iterationCount - 1, Math.floor((beat - fragment.startBeat) / loopLengthBeats));
    return repeatOf(source, fragment, { iterationCount, loopLengthBeats }, index);
}

/**
 * The source beat read at `timelineBeat` on pass 0 of a frozen MIDI take:
 * `timelineBeat - (source.phaseHeadBeat - source.sourceEntryBeat)`.
 *
 * Matches `projectFrozenMidiTakeWindow`'s `beatOffset` subtraction bit-for-bit
 * so non-dyadic beats (e.g. triplets) never drift by ULPs across callers.
 */
export function frozenMidiTakeSourceBeat(
    source: FrozenMidiTakeSource,
    timelineBeat: number,
    passHeadBeat: number = source.phaseHeadBeat
): number {
    if (timelineBeat === passHeadBeat) {
        return source.sourceEntryBeat;
    }
    return timelineBeat - (passHeadBeat - source.sourceEntryBeat);
}

/**
 * The beat a frozen take counts its loop occurrences from: the media origin
 * live comp playback counted it from when it was captured, carried with the
 * pass head through every split and Delete Time since. A source captured
 * before that origin was recorded counts from where its source's first beat
 * sounds, which is the same beat whenever its clip carried no MIDI offset.
 */
export function frozenMidiTakeOccurrenceOriginBeat(source: FrozenMidiTakeSource): number {
    return source.phaseHeadBeat - (source.occurrenceOriginDepthBeats ?? source.sourceEntryBeat);
}
