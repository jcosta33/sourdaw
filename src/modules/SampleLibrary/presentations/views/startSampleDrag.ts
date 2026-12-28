import { SAMPLE_DRAG_MIME_TYPE } from '#/utils/dragMimeTypes';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Bpm, type SampleRecord } from '../../models/LibraryTypes';

export function startSampleDrag(
    event: React.DragEvent,
    sample: SampleRecord,
    sync: boolean,
    sourceBpm: Bpm | undefined
): void {
    const timing = sync ? { mode: 'sync', sourceBpm } : { mode: 'raw' };
    if (timing.mode === 'sync' && timing.sourceBpm === undefined) {
        event.preventDefault();
        notifyUser('Enter a source BPM from 20 to 400, or turn off Sync to place the original audio.', 'warning');
        return;
    }
    event.dataTransfer.setData(
        SAMPLE_DRAG_MIME_TYPE,
        JSON.stringify({
            name: sample.displayName,
            id: sample.id,
            path: sample.relativePath,
            libraryRootId: sample.libraryRootId,
            bpm: sample.analysis?.bpm,
            key: sample.analysis?.key,
            timing,
        })
    );
    event.dataTransfer.effectAllowed = 'copy';
}
