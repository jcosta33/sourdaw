import { type builtinSynthVoice } from '#/modules/AudioEngine/useCases';

import { createSynthVoiceReader } from './createSynthAutomationWindow';
import { registerMonitoredSynthVoice, type HeldSynthVoice } from './heldSynthVoiceState';
import { prepareSynthProjection } from './prepareSynthProjection';

type Voice = ReturnType<typeof builtinSynthVoice.read>;
type Note = Omit<Parameters<Voice['scheduleAutomatedNote']>[0], 'followedParams'>;

export function startMonitoredSynthVoice(trackId: string, deviceId: string, admittedBeat: number, note: Note) {
    const prepared = prepareSynthProjection(trackId, deviceId);
    if (!prepared) {
        return null;
    }
    const { voice, projection, lanes } = prepared;
    const { followedParams, laneParams } = projection.parametersForNote(admittedBeat, Infinity);
    if (followedParams.size === 0) {
        return null;
    }

    const { source, advance, retireAutomation } = voice.scheduleAutomatedNote({ ...note, followedParams });
    const lastRead: HeldSynthVoice['lastRead'] = new Map();
    const lateLanes =
        followedParams.size > laneParams.size
            ? {
                  params: new Set<string>(),
                  eligibleLaneIds: new Set(lanes.filter((lane) => lane.trackId === trackId).map((lane) => lane.id)),
                  gateEndTime: note.startTime + note.duration,
              }
            : undefined;
    const valueAt = createSynthVoiceReader({
        projection,
        params: note.params,
        lastRead,
        laneParams,
        lateLanes,
        beatAtFrame: () => () => admittedBeat,
        windowOpeningTime: () => note.startTime,
    });
    advance({ valueAt, untilTime: note.startTime + 1e-6 });
    const retire = registerMonitoredSynthVoice({
        trackId,
        voice: { deviceId, params: note.params, lastRead, laneParams, lateLanes, advance },
        retireAutomation,
    });
    return { source, retire };
}
