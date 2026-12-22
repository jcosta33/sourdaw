import {
    frozenMidiTakeRepeats,
    frozenMidiTakeSourceBeat,
    type FrozenMidiTakeFragment,
    type FrozenMidiTakeRepeat,
} from '../../stores/frozenMidiTakeRepeats';
import { type FrozenMidiTakeSource } from '../../stores/isFrozenMidiTakeSource';
import { selectMidiNotesForRecordingPass } from '../../stores/selectMidiNotesForRecordingPass';

/** One comped region as far as it reads a take's rows. */
type TakeRegion = {
    readonly sourceClipId: string;
    readonly source: FrozenMidiTakeSource;
    readonly fragment: FrozenMidiTakeFragment;
    readonly recordingPassIndex?: number;
};

type TakeRow = { readonly id: string; readonly startBeat: number };

/**
 * Source beats from a row to the loop end of a looping repeat, past which the repeat does not sound it: a row
 * delayed that far goes silent or moves to the loop start. A row on the loop end opens a pass and has all of
 * it. Infinity when the repeat does not loop.
 */
function loopRoomBeats(source: FrozenMidiTakeSource, repeat: FrozenMidiTakeRepeat, rowStartBeat: number): number {
    if (!repeat.loops) {
        return Infinity;
    }
    const loopEndBeat = frozenMidiTakeSourceBeat(source, repeat.startBeat, repeat.passHeadBeat) + repeat.strideBeats;
    // Not `positiveLoopModulo`: it snaps a rounding error short of the loop end onto it, giving a whole pass.
    const remainderBeats = (loopEndBeat - rowStartBeat) % repeat.strideBeats;
    const roomBeats = remainderBeats < 0 ? remainderBeats + repeat.strideBeats : remainderBeats;
    if (roomBeats === 0) {
        return repeat.strideBeats;
    }
    return roomBeats;
}

/** The end of what the region reads, and the loop end of each of its repeats. */
function regionRoomBeats({ source, fragment }: TakeRegion, rowStartBeat: number): number {
    let readRoomBeats = (source.readEndBeat ?? Infinity) - rowStartBeat;
    if (readRoomBeats <= 0) {
        // The region does not read the row, so delaying it takes nothing away.
        readRoomBeats = Infinity;
    }
    const repeats = frozenMidiTakeRepeats(source, fragment, fragment.startBeat, fragment.endBeat);
    return Math.min(readRoomBeats, ...repeats.map((repeat) => loopRoomBeats(source, repeat, rowStartBeat)));
}

/**
 * How far a take row may be delayed, in source beats, before a region reading it stops sounding it or sounds
 * it from its loop start. A region showing no view of the row counts too: a delay can carry the row into it.
 */
export function createTakeRowRoom(regions: readonly TakeRegion[]): (sourceClipId: string, row: TakeRow) => number {
    const roomByRow = new Map<string, number>();
    const readers = regions.map((region) => {
        const rows = selectMidiNotesForRecordingPass(region.source.rows.notes.value, region.recordingPassIndex);
        return { region, rowIds: new Set(rows.map((note) => note.id)) };
    });
    return (sourceClipId, row) => {
        const key = JSON.stringify([sourceClipId, row.id]);
        const known = roomByRow.get(key);
        if (known !== undefined) {
            return known;
        }
        const reading = readers.filter(
            ({ region, rowIds }) => region.sourceClipId === sourceClipId && rowIds.has(row.id)
        );
        const roomBeats = Math.min(...reading.map(({ region }) => regionRoomBeats(region, row.startBeat)));
        roomByRow.set(key, roomBeats);
        return roomBeats;
    };
}
