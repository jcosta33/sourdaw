import { shiftLoopOriginEntry } from '#/utils/clipLoopOrigin';

import { type ClipPreviewPosition } from '../../stores/clipDragPreviewRef';

/** The position a moved clip previews, with its loop anchor shifted by the same content delta as commit. */
export function previewClipMovePosition(
    orig: ClipPreviewPosition,
    destination: { readonly id: string },
    startBeat: number
): ClipPreviewPosition {
    return {
        trackId: destination.id,
        startBeat,
        endBeat: startBeat + (orig.endBeat - orig.startBeat),
        ...shiftLoopOriginEntry(orig, startBeat - orig.startBeat),
    };
}
