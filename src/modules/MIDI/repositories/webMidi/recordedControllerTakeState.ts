/**
 * The notes (for overdub passes) and controller / pitch-bend rows of the take
 * being recorded, held in memory until the take commits or the overdub pass lands.
 *
 * A singleton, as the rest of the channel state is. The CRDT-backed `midiStore`
 * reconciles a clip's whole row list on every write, so writing each message as
 * it arrives makes every flush slower the longer the take runs; the rows are
 * written once per clip, by `commitRecordedControllers` or `landOverdubPass`,
 * instead.
 *
 * Rows are in arrival order and carry the ids they will hold in the store, so
 * the redo snapshot the commit captures before it writes names the very rows the
 * write then lands.
 */
import { type MidiCC, type MidiNote, type MidiPitchBend } from '../../models/MidiNote';

/** A controller message as the live input reports it, before it is given an id. */
export type RecordedCcRow = Omit<MidiCC, 'id'>;
export type RecordedPitchBendRow = Omit<MidiPitchBend, 'id'>;

export type RecordedControllerBuffer = {
    /** Notes buffered for an overdub pass landing; empty for an opened clip's commit. */
    notes: MidiNote[];
    cc: MidiCC[];
    pitchBend: MidiPitchBend[];
    /**
     * The registered-parameter state the live input held per channel, as declaration rows at beat 0, when
     * the take being recorded first filed a row into this clip, before that row's own message moved it.
     * One take can file rows into several clips, so the state it overdubs each of them under is the one
     * live when it reached that clip, not the one at its rising edge. A take into a clip an earlier take
     * already holds rows in (an overdub, or a carried-over clip) has no beat-0 seed there, so when it ends
     * its rows are declared from this state onward wherever they meet the earlier take's
     * (`declareOverdubRegisteredState`). It lives on the buffer so every path that drops the buffer drops it.
     */
    registeredStateAtFirstRow: readonly MidiCC[] | undefined;
};

export type RecordedRowCounts = {
    cc: number;
    pitchBend: number;
    /**
     * How far into a carried-over buffer declarations have already been inserted,
     * the registered-parameter state left live at that boundary so a later
     * planning pass or buffered suffix continues from it without re-declaring,
     * and the IDs of changeover declarations inserted so retirement or a late
     * `finish()` can strip them cleanly.
     */
    declared?: {
        cc: number;
        pitchBend: number;
        stateAfter: readonly MidiCC[];
        insertedIds: ReadonlySet<string>;
    };
};

type RecordedControllerTakeState = {
    buffers: Map<string, RecordedControllerBuffer>;
    /**
     * Clips a take opened whose commit has not taken their buffer yet. Their
     * commit flushes them; any other clip a take records into flushes when the
     * take ends.
     */
    openedClipIds: Set<string>;
    /**
     * Clips whose commit already took their buffer, so a message arriving after
     * it belongs to no take: the take that opened the clip is the one that ended.
     */
    committedClipIds: Set<string>;
    /**
     * Clips whose `commitRecording` `describe` has already captured its redo snapshot
     * (`prepareRecordedControllersCommit`), until `finish()`, retirement, or discard clears it.
     */
    preparedCommitClipIds: Map<string, symbol>;
    /**
     * Clips an earlier take opened and a later take is recording into while that
     * earlier commit still waits, with the number of rows their buffer held when
     * the later take began: the rows before those counts are the earlier take's.
     * Their commit lands inside the later take, which keeps recording into the
     * clip as an overdub, so it closes nothing.
     */
    carriedOverClips: Map<string, RecordedRowCounts>;
    /**
     * The pedals held on the live input when a take began, owed to the clip that
     * take opened on the input's track, as rows at the clip's beat 0.
     */
    heldPedalSeeds: Map<string, readonly MidiCC[]>;
    /**
     * The RPN 0 declarations of the pitch-bend range the live input held per
     * channel when a take began, owed to the clip that take opened on the input's
     * track, as rows at the clip's beat 0. Kept apart from the pedals because the
     * rows are one ordered message sequence: a take's own row at beat 0 never
     * stands in for part of it.
     */
    bendRangeSeeds: Map<string, readonly MidiCC[]>;
    /**
     * The pitch wheels the live input held off centre when a take began, owed to the clip that
     * take opened on the input's track, as bend rows at the clip's beat 0. A note struck before
     * the wheel next moves sounds bent live, and the take records a bend only when one arrives.
     */
    heldWheelSeeds: Map<string, readonly MidiPitchBend[]>;
    /**
     * The tail of the overdub passes landing in the store, one after another in the order they
     * ended. A pass plans its declarations against the rows the clip holds when its turn comes,
     * so an earlier pass that landed is in them and one that was refused is not. It never rejects.
     */
    overdubLanding: Promise<void>;
    /**
     * Session mix latency (seconds) captured when the current take started, so
     * mid-take device or routing changes cannot shift the timeline placement of
     * notes and controllers within one take.
     */
    takeMixLatencySeconds: number | null;
};

export const recordedControllerTakeState: RecordedControllerTakeState = {
    buffers: new Map(),
    openedClipIds: new Set(),
    committedClipIds: new Set(),
    preparedCommitClipIds: new Map(),
    carriedOverClips: new Map(),
    heldPedalSeeds: new Map(),
    bendRangeSeeds: new Map(),
    heldWheelSeeds: new Map(),
    overdubLanding: Promise.resolve(),
    takeMixLatencySeconds: null,
};
