import { getAudioContext } from '#/modules/AudioEngine/useCases';

import { samplesToBeat, secondsBetweenBeats } from '../../models/TempoMap';
import { getTransportState } from '../../repositories/transport/getTransportState';
import { captureGestureBeat } from '../../stores/captureGestureBeat';
import { tempoMapStore } from '../../stores/tempoMapStore';

/** Freeze the ending gesture's clock conversion before a capture flush can edit it. */
export function captureRecordingEnd(
    receipt?: {
        contextSeconds: number;
        beatAtContextSeconds: (seconds: number) => number;
        midiPosition?: { beat: number; passIndex: number };
    },
    context?: AudioContext
) {
    const transport = getTransportState();
    if (!transport) {
        return undefined;
    }
    if (receipt) {
        return { ...receipt, rolling: transport.isPlaying };
    }
    const contextSeconds = (context ?? getAudioContext()).currentTime;
    const beat = captureGestureBeat();
    const tempo = transport.tempo;
    const changes = structuredClone(tempoMapStore.value?.changes ?? []);
    const songSeconds = secondsBetweenBeats(changes, 0, beat, tempo);
    return {
        contextSeconds,
        /** Whether the transport was rolling when the ending was read, so the beat it read is a live one. */
        rolling: transport.isPlaying,
        beatAtContextSeconds: (seconds: number): number =>
            samplesToBeat(changes, songSeconds + seconds - contextSeconds, tempo, 1),
    };
}
