import { type ClipLoopFieldsSnapshot } from '../../events/arrangementClipLoopFieldSnapshots';

/**
 * What a trim of the end does to a clip's loop fields. `played` is a fresh trim:
 * write out the loop the clip played, if it stores no length. `unchanged` leaves
 * them, as a history entry that recorded none expects. A recorded change
 * restores each field whose current value still holds that field's `from`,
 * independently of fields changed since the trim.
 */
export type ClipEndTrimLoopWrite =
    'played' | 'unchanged' | Readonly<{ from: ClipLoopFieldsSnapshot; to: ClipLoopFieldsSnapshot }>;

type RecordedEndTrim = Readonly<{
    expectedEndBeat?: number;
    loopChange?: Readonly<{ from: ClipLoopFieldsSnapshot; to: ClipLoopFieldsSnapshot }>;
}>;

/**
 * The loop write a trim of the end request carries. A recorded inverse or redo,
 * which guards the end it expects, writes only what it recorded.
 */
export function readEndTrimLoopWrite({ expectedEndBeat, loopChange }: RecordedEndTrim): ClipEndTrimLoopWrite {
    if (loopChange !== undefined) {
        return loopChange;
    }
    return expectedEndBeat === undefined ? 'played' : 'unchanged';
}
