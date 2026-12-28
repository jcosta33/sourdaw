import { type builtinSynthVoice } from '#/modules/AudioEngine/useCases';

import { createLaneIdLookup } from './createLaneIdLookup';
import { createLateSynthLanes } from './createLateSynthLanes';
import { FIRST_POINT_REACH_SECONDS } from './createSynthAutomationWindow';
import { createSynthVoiceReader } from './createSynthVoiceReader';
import { registerMonitoredSynthVoice, type HeldSynthVoice } from './heldSynthVoiceState';
import { prepareSynthProjection } from './prepareSynthProjection';

type Voice = ReturnType<typeof builtinSynthVoice.read>;
type Note = Omit<Parameters<Voice['scheduleAutomatedNote']>[0], 'followedParams'>;

export function prepareMonitoredSynthVoice(trackId: string, deviceId: string) {
    const prepared = prepareSynthProjection(trackId, deviceId);
    if (!prepared) {
        return null;
    }
    const { voice, projection, lanes } = prepared;
    let laneIds: ReturnType<typeof createLaneIdLookup> | undefined;
    function laneIdsAtNoteStart(id: string): ReadonlySet<string> {
        laneIds ??= createLaneIdLookup(lanes);
        return laneIds(id);
    }
    return (admittedBeat: number, note: Note, initialCents = 0) => {
        const { followedParams, laneParams } = projection.parametersForNote(admittedBeat, Infinity);
        if (followedParams.size === 0) {
            return null;
        }

        const { source, advance, retireAutomation, setPitchBend } = voice.scheduleAutomatedNote({
            ...note,
            followedParams,
            monitoredPitchBend: { initialCents },
        });
        const lastRead: HeldSynthVoice['lastRead'] = new Map();
        const lateLanes = createLateSynthLanes({
            followedParams,
            laneParams,
            eligibleLaneIds: laneIdsAtNoteStart,
            trackId,
            gateEndTime: note.startTime + note.duration,
        });
        const valueAt = createSynthVoiceReader({
            projection,
            params: note.params,
            lastRead,
            laneParams,
            lateLanes,
            beatAtFrame: () => () => admittedBeat,
            windowOpeningTime: () => note.startTime,
        });
        advance({ valueAt, untilTime: note.startTime + FIRST_POINT_REACH_SECONDS });
        const retire = registerMonitoredSynthVoice({
            trackId,
            voice: { deviceId, params: note.params, lastRead, laneParams, lateLanes, advance },
            retireAutomation,
        });
        return { source, retire, setPitchBend };
    };
}
