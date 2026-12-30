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
        const beforeValue = key === 'loopLength' ? usableLoopLength(before.loopLength) : (before[key] ?? null);
        change.before[key] = beforeValue;
        change.after[key] = after[key] ?? null;
        writes = true;
    }
    return writes ? change : undefined;
}

function usableLoopLength(value: number | undefined): number | null {
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}
