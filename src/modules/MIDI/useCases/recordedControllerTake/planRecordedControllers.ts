import { type MidiCC, type MidiPitchBend } from '../../models/MidiNote';
import { recordedControllerTakeState } from '../../repositories/webMidi/recordedControllerTakeState';
import { clipMediaOriginBeat } from '../../services/clipMediaOriginBeat';
import { pitchBendLaneKey } from '../../services/pitchBendLaneKey';

import { declareOverdubRegisteredState } from './declareOverdubRegisteredState';
import { planPedalLifts } from './planPedalLifts';

/** The clip a take's rows are planned for, as the timeline holds it. */
export type RecordedClipSpan = {
    id: string;
    startBeat: number;
    endBeat: number;
    midiOffsetBeats?: number;
};

type PlanRecordedControllersInput = {
    clip: RecordedClipSpan;
};

export type RecordedControllerPlan = {
    cc: MidiCC[];
    pitchBend: MidiPitchBend[];
};

/**
 * Whether the take's first pass records a row of the seed's lane (a pedal's
 * controller and channel, a wheel's channel and scope) at beat 0 itself. A loop take overlays every pass into one clip, and a pass
 * only moves forward, so a row at beat 0 that arrives after a row later in the
 * clip belongs to a later pass: it does not stand in for the press the start
 * of the take owes.
 */
function isRecordedAtBeatZero<TRow extends { beat: number }>(
    rows: readonly TRow[],
    isSameLane: (row: TRow) => boolean
): boolean {
    for (const row of rows) {
        if (row.beat > 0) {
            return false;
        }
        if (isSameLane(row)) {
            return true;
        }
    }
    return false;
}

/**
 * The rows a commit of `clip` will write: the take's buffered rows, led by
 * the pitch-bend range the input had declared and the pedals that were already
 * held when the take began (except those the take records at beat 0 itself), and
 * its bend lane led by the wheels held off centre when it began (except a lane,
 * `pitchBendLaneKey`, the take records a bend in at beat 0 itself); the controller list
 * closed by a lift for each pedal the take leaves
 * engaged (`planPedalLifts`), on the clip's closing line. Empty for a clip with nothing buffered or whose commit already
 * took its buffer.
 *
 * For an opened carried-over clip, declares any undeclared carried-over rows
 * into the buffer once so the commit and its redo snapshot carry those
 * declarations with the same ids. Does not consume the buffer.
 */
function readOpenedSeed<TRow>(opened: boolean, seeds: ReadonlyMap<string, readonly TRow[]>, clipId: string) {
    if (!opened) {
        return [];
    }
    return seeds.get(clipId) ?? [];
}

export function planRecordedControllers({ clip }: PlanRecordedControllersInput): RecordedControllerPlan {
    const { buffers, openedClipIds, carriedOverClips, heldPedalSeeds, bendRangeSeeds, heldWheelSeeds } =
        recordedControllerTakeState;
    const opened = openedClipIds.has(clip.id);
    if (opened && carriedOverClips.has(clip.id)) {
        declareOverdubRegisteredState(clip.id);
    }
    const buffer = buffers.get(clip.id);
    const recordedCc = buffer?.cc ?? [];
    const recordedPitchBend = buffer?.pitchBend ?? [];
    const seedRows = readOpenedSeed(opened, heldPedalSeeds, clip.id).filter(
        (seed) =>
            !isRecordedAtBeatZero(
                recordedCc,
                (row) => row.controller === seed.controller && row.channel === seed.channel
            )
    );
    const wheelRows = readOpenedSeed(opened, heldWheelSeeds, clip.id).filter(
        (seed) => !isRecordedAtBeatZero(recordedPitchBend, (row) => pitchBendLaneKey(row) === pitchBendLaneKey(seed))
    );
    const bendRangeRows = readOpenedSeed(opened, bendRangeSeeds, clip.id);
    const takenRows = [...bendRangeRows, ...seedRows, ...recordedCc];

    const lifts = planPedalLifts({
        rows: takenRows,
        closingLineBeat: clip.endBeat - clipMediaOriginBeat(clip),
    });

    return {
        cc: [...takenRows, ...lifts],
        pitchBend: [...wheelRows, ...recordedPitchBend],
    };
}
