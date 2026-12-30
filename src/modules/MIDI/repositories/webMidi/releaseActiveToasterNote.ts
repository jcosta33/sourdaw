import type { ActiveNoteData } from '../../models/WebMidiTypes';
import type { GetWebMidiTrackStrip } from './engineStripAccess';

export function releaseActiveToasterNote(
    noteData: ActiveNoteData,
    getTrackStrip: GetWebMidiTrackStrip,
    channel?: number,
    voiceId?: number
): void {
    const route = noteData.toasterRoute;
    if (!route) {
        return;
    }

    delete noteData.toasterRoute;
    const strip = getTrackStrip(noteData.instrumentTrackId);
    const deviceNode = strip?.deviceNodes.find((candidate) => candidate.deviceId === route.deviceId);
    if (voiceId !== undefined) {
        deviceNode?.toasterControls?.noteOff(route.pad, undefined, channel, voiceId);
    } else if (channel !== undefined) {
        deviceNode?.toasterControls?.noteOff(route.pad, undefined, channel);
    } else {
        deviceNode?.toasterControls?.noteOff(route.pad);
    }
}
