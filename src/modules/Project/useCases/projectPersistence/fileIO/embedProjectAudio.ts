import { type ProjectData, type ProjectExportedAudioBuffer } from '../../../models/ProjectData';

import { type ProjectSnapshot } from './captureProjectSnapshot';

/** Put packed audio into a snapshot's project and count what could not be packed. */
export function embedProjectAudio(
    snapshot: ProjectSnapshot,
    packed: Record<string, ProjectExportedAudioBuffer>
): { data: ProjectData; missingBufferCount: number } {
    const audioBuffers = { ...packed };
    for (const id of snapshot.freezeOnlyBufferIds) {
        const buffer = audioBuffers[id];
        if (buffer) {
            audioBuffers[id] = { ...buffer, freezeProjectId: snapshot.data.meta.createdAt };
        }
    }
    const missingBufferCount = snapshot.audioBufferIds.filter((id) => !(id in audioBuffers)).length;
    return {
        data: {
            ...snapshot.data,
            audioBuffers: Object.keys(audioBuffers).length > 0 ? audioBuffers : undefined,
        },
        missingBufferCount,
    };
}
