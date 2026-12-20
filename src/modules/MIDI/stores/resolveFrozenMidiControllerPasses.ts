import { frozenMidiTakeRepeats, type FrozenMidiTakeFragment } from './frozenMidiTakeRepeats';
import { isFrozenMidiTakeSource } from './isFrozenMidiTakeSource';
import { projectFrozenMidiTakeWindow } from './projectFrozenMidiTakeWindow';

/** A played clip that may sound a frozen take: its fragment, and the take's source when it carries one. */
export type FrozenMidiTakeClip = FrozenMidiTakeFragment & {
    readonly midiTakeSource?: unknown;
};

/**
 * The stored controller and bend passes a frozen take plays through its clip,
 * one per repeat, read from the take's original pass clock (including cuts
 * into a pass). Every carrier of a frozen take's controllers and bends, live
 * Web Audio and hosted alike, plays these same passes. A clip without a take
 * source has none.
 */
export function resolveFrozenMidiControllerPasses(clip: FrozenMidiTakeClip) {
    const source = clip.midiTakeSource;
    if (source === undefined) {
        return [];
    }
    if (!isFrozenMidiTakeSource(source)) {
        throw new Error('Invalid frozen MIDI take source');
    }
    const passes = [];
    for (const repeat of frozenMidiTakeRepeats(source, clip, clip.startBeat, clip.endBeat)) {
        const startBeat = Math.max(repeat.startBeat, clip.startBeat);
        const endBeat = Math.min(repeat.endBeat, clip.endBeat);
        if (startBeat >= endBeat) {
            continue;
        }
        const value = projectFrozenMidiTakeWindow({
            source,
            fragment: clip,
            absoluteOccurrenceIndex: repeat.absoluteOccurrenceIndex,
            fromBeat: clip.startBeat,
            toBeat: clip.endBeat,
        });
        if (!value) {
            throw new Error('Invalid frozen MIDI take window');
        }
        passes.push({
            clip: { startBeat, endBeat, midiOffsetBeats: startBeat },
            controlChanges: [...value.controlChanges, ...value.closingControlChanges],
            pitchBends: value.pitchBends,
            sourceControlChanges: source.rows.controlChanges.value,
            sourceBeatOffset: repeat.passHeadBeat - source.sourceEntryBeat,
        });
    }
    return passes;
}
