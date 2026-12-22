import { type ClipLoopLengthWrite } from '../clipLoop/writeClipLoopLength';

type RecordedEndTrim = Readonly<{
    expectedEndBeat?: number;
    loopLength?: number | null;
}>;

/**
 * The loop length write a trim of the end request carries. A recorded inverse
 * or redo, which guards the end it expects, writes only what it recorded: one
 * recorded without a length leaves the key alone.
 */
export function readEndTrimLoopLengthWrite({ expectedEndBeat, loopLength }: RecordedEndTrim): ClipLoopLengthWrite {
    if (loopLength !== undefined) {
        return loopLength;
    }
    return expectedEndBeat === undefined ? 'played' : 'unchanged';
}
