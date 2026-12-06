import { listPrintedFieldRefs } from './listPrintedFieldRefs';
import { type readPrintedTrack } from './readPrintedTrack';

/**
 * Every field of a printed track as alternating key and value, in key order, for reference comparison. The
 * print rebuilds each MIDI FX row on every read, so the chain is listed by its row count and each row's printed
 * fields instead of by the rebuilt row objects, which two reads of unchanged state never share.
 */
export function listPrintedTrackRefs(printed: ReturnType<typeof readPrintedTrack>): unknown[] {
    return Object.entries(printed)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .flatMap(([field, value]) => {
            if (field === 'midiFx') {
                return [field, printed.midiFx.length, ...printed.midiFx.flatMap(listPrintedFieldRefs)];
            }
            return [field, value];
        });
}
