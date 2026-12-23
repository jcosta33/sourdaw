import { type ProjectData, type ProjectExportedAudioBuffer } from '../../../models/ProjectData';

import { type ProjectSnapshot } from './captureProjectSnapshot';

/** Put packed audio into a snapshot's project and count what could not be packed. */
export function embedProjectAudio(
    snapshot: ProjectSnapshot,
    packed: Record<string, ProjectExportedAudioBuffer>
): { data: ProjectData; missingBufferCount: number } {
    const freezeOnly = new Set(snapshot.freezeOnlyBufferIds);
    const audioBuffers: Record<string, ProjectExportedAudioBuffer> = {};
    for (const [id, buffer] of Object.entries(packed)) {
        if (freezeOnly.has(id)) {
            audioBuffers[id] = { ...buffer, freezeProjectId: snapshot.data.meta.createdAt };
        } else {
            audioBuffers[id] = buffer;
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
