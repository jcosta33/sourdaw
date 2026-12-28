import { type ClipLoopFieldsSnapshot } from '../../events/arrangementClipLoopFieldSnapshots';
import { type Clip } from '../../models/Track';

/** The loop fields an end trim writes, as each side holds them, or `undefined` when it writes none. */
export function readEndTrimLoopChange(
    before: Clip,
    after: Clip
): { before: ClipLoopFieldsSnapshot; after: ClipLoopFieldsSnapshot } | undefined {
    const change: { before: ClipLoopFieldsSnapshot; after: ClipLoopFieldsSnapshot } = { before: {}, after: {} };
    let writes = false;
    for (const key of ['loopLength', 'loopOriginBeat'] as const) {
        if (Object.is(before[key], after[key])) {
            continue;
        }
        change.before[key] = before[key] ?? null;
        change.after[key] = after[key] ?? null;
        writes = true;
    }
    return writes ? change : undefined;
}
