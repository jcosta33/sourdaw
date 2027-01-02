import { SAMPLE_DRAG_MIME_TYPE } from '#/utils/dragMimeTypes';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { type SampleDragTiming } from '#/utils/sampleDragTiming';

import { type Bpm, type SampleRecord } from '../../models/LibraryTypes';

const MISSING_SYNC_PLACEMENT_BPM_MESSAGE =
    'Enter a source BPM from 20 to 400, or turn off Sync to place the original audio.';

export function admitSamplePlacementTiming(sync: boolean, sourceBpm: Bpm | undefined): SampleDragTiming | null {
    if (!sync) {
        return { mode: 'raw' };
    }
    if (sourceBpm === undefined) {
        notifyUser(MISSING_SYNC_PLACEMENT_BPM_MESSAGE, 'warning');
        return null;
    }
    return { mode: 'sync', sourceBpm };
}

export function startSampleDrag(
    event: React.DragEvent,
    sample: SampleRecord,
    sync: boolean,
    sourceBpm: Bpm | undefined
): void {
    const timing = admitSamplePlacementTiming(sync, sourceBpm);
    if (timing === null) {
        event.preventDefault();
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
