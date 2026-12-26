import { type TransportState } from '../../models/TransportState';

import { getOwnedRecordingClipIds } from './getOwnedRecordingClipIds';
import { type schedulerSession } from './schedulerSession';
import { stageLoopWrapTakes } from './stageLoopWrapTakes';

export function stageUnstagedSeamAudioTakes(input: {
    current: TransportState;
    seam: NonNullable<typeof schedulerSession.pendingSeam>;
    planned: boolean;
}): void {
    const { current, seam, planned } = input;
    const stagedAudioClipIds = seam.stagedAudioClipIds ?? new Set<string>();
    seam.stagedAudioClipIds = stagedAudioClipIds;
    const unstaged = new Set(getOwnedRecordingClipIds().filter((id) => !stagedAudioClipIds.has(id)));
    if (unstaged.size === 0) {
        return;
    }
    stageLoopWrapTakes(
        current,
        seam.seamAudioTime,
        {
            planned,
            startBeat: seam.destinationBeat,
            endBeat: seam.endBeat,
            sourceLoopBounds: { startBeat: seam.destinationBeat, endBeat: seam.endBeat },
            nextPassStartBeat: planned ? undefined : seam.destinationBeat,
            onlyClipIds: unstaged,
            recordStagedAudioClipIds: stagedAudioClipIds,
        },
        'audio'
    );
}
