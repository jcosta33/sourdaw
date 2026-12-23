import { createHandler } from '#/utils/createHandler';

import { kneadClipOperations } from '../../useCases/kneadClipOperations';
import { restoreClipPitchAnalysis } from '../../useCases/restoreClipPitchAnalysis';

/**
 * Inverse of `commitPitchEdit`. Puts the clip back exactly as the commit found it:
 * the pre-edit file pointer and audio buffer, and the pitch analysis the commit
 * consumed. The buffer matters as much as the file — playback, export and the next
 * analysis all resolve a clip through `audioBufferId`, so restoring the path alone
 * left the clip still playing the baked render.
 *
 * Only ever dispatched as an inverse action (with `skipUndo`) from the undo engine,
 * so it is not itself undoable.
 */
export const handleRestoreClipFileId = createHandler<'restoreClipFileId'>({
    execute: (action) => {
        const { clipId, fileId, audioBufferId, assetHash, blobs, contour } = action.payload;
        if (
            !kneadClipOperations
                .read('restoreClipFileId')
                .updateAudio(clipId, { kind: 'restore', fileId, audioBufferId, assetHash })
        ) {
            return { status: 'conflict' };
        }
        restoreClipPitchAnalysis(clipId, { blobs, contour });
        return undefined;
    },
    describe: () => ({ label: 'Restore Clip Audio' }),
    undoable: false,
});
