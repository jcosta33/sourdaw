import {
    frozenMidiTakeRepeats,
    frozenMidiTakeSourceBeat,
    type FrozenMidiTakeFragment,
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

/** The loop end of one looping repeat, in source beats. */
type TakeLoop = { readonly endBeat: number; readonly strideBeats: number };

type RegionReader = {
    readonly sourceClipId: string;
    readonly rowIds: ReadonlySet<string>;
    readonly readEndBeat: number;
    readonly loops: readonly TakeLoop[];
};

function readRegion({ sourceClipId, source, fragment, recordingPassIndex }: TakeRegion): RegionReader {
    const rows = selectMidiNotesForRecordingPass(source.rows.notes.value, recordingPassIndex);
    const loops = frozenMidiTakeRepeats(source, fragment, fragment.startBeat, fragment.endBeat)
        .filter((repeat) => repeat.loops)
        .map(({ startBeat, passHeadBeat, strideBeats }) => ({
            endBeat: frozenMidiTakeSourceBeat(source, startBeat, passHeadBeat) + strideBeats,
            strideBeats,
        }));
    return {
        sourceClipId,
        rowIds: new Set(rows.map((note) => note.id)),
        readEndBeat: source.readEndBeat ?? Infinity,
        loops,
    };
}

/**
 * Source beats from a row to a loop end, past which that repeat does not sound it: a row delayed that far goes
 * silent or moves to the loop start. A row on the loop end opens a pass and has all of it.
 */
function loopRoomBeats({ endBeat, strideBeats }: TakeLoop, rowStartBeat: number): number {
    // Not `positiveLoopModulo`: it snaps a rounding error short of the loop end onto it, giving a whole pass.
    const remainderBeats = (endBeat - rowStartBeat) % strideBeats;
    const roomBeats = remainderBeats < 0 ? remainderBeats + strideBeats : remainderBeats;
    if (roomBeats === 0) {
        return strideBeats;
    }
    return roomBeats;
}

/** The end of what the region reads, and the loop end of each of its repeats. */
function regionRoomBeats({ readEndBeat, loops }: RegionReader, rowStartBeat: number): number {
    let roomBeats = readEndBeat - rowStartBeat;
    if (roomBeats <= 0) {
        // The region does not read the row, so delaying it takes nothing away.
        roomBeats = Infinity;
    }
    for (const loop of loops) {
        roomBeats = Math.min(roomBeats, loopRoomBeats(loop, rowStartBeat));
    }
    return roomBeats;
}

/**
 * How far a take row may be delayed, in source beats, before a region reading it stops sounding it or sounds
 * it from its loop start. A region showing no view of the row counts too: a delay can carry the row into it.
 * Nothing is read until the first question, so a projection that never strums pays nothing.
 */
export function createTakeRowRoom(
    regions: readonly TakeRegion[]
): (owner: { readonly sourceClipId: string; readonly row: TakeRow }) => number {
    const roomByRow = new Map<string, number>();
    let readers: readonly RegionReader[] | undefined;
    return ({ sourceClipId, row }) => {
        const key = JSON.stringify([sourceClipId, row.id]);
        const known = roomByRow.get(key);
        if (known !== undefined) {
            return known;
        }
        readers ??= regions.map(readRegion);
        let roomBeats = Infinity;
        for (const reader of readers) {
            if (reader.sourceClipId === sourceClipId && reader.rowIds.has(row.id)) {
                roomBeats = Math.min(roomBeats, regionRoomBeats(reader, row.startBeat));
            }
        }
        roomByRow.set(key, roomBeats);
        return roomBeats;
    };
}
