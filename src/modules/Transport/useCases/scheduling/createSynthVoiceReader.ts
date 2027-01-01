import { getAudioContext } from '#/modules/AudioEngine/useCases';
import { type BuiltinSynthAutomation } from '#/utils/builtinSynthAutomation';

import { type HeldSynthVoice } from './heldSynthVoiceState';

type ValueAt = Parameters<HeldSynthVoice['advance']>[0]['valueAt'];

type CreateSynthVoiceReaderInput = {
    projection: BuiltinSynthAutomation | null;
    params: HeldSynthVoice['params'];
    lastRead: HeldSynthVoice['lastRead'];
    laneParams: ReadonlySet<string>;
    lateLanes: HeldSynthVoice['lateLanes'];
    /** The caller's frame-to-beat inverse, taken only when lanes are read. */
    beatAtFrame: () => (frame: number) => number;
    windowOpeningTime: () => number;
};

/** The values a voice reads: its lanes as they are now, else the settings in `params`. */
export function createSynthVoiceReader({
    projection,
    params,
    lastRead,
    laneParams,
    lateLanes,
    beatAtFrame: getBeatAtFrame,
    windowOpeningTime,
}: CreateSynthVoiceReaderInput): ValueAt {
    if (!projection) {
        return (param) => {
            lastRead.set(param, { value: params[param] });
            return params[param];
        };
    }
    const beatAtFrame = getBeatAtFrame();
    const { sampleRate } = getAudioContext();
    // The voice reads every parameter at one point before the next, so one inversion serves them all.
    let read: { time: number; beat: number } | undefined;
    let openingTime: number | undefined;
    return (param, time) => {
        if (read?.time !== time) {
            // `beatToSamples` rounds a beat to a whole sample, so the inverse can land up to half a sample
            // before that beat. Reading half a sample later counts a point on the note's own beat.
            read = { time, beat: beatAtFrame(time * sampleRate + 0.5) };
        }
        let reading: ReturnType<BuiltinSynthAutomation['readAtBeat']> | undefined;
        if (laneParams.has(param)) {
            reading = projection.readAtBeat(param, read.beat, lastRead.get(param));
        } else if (lateLanes?.params.has(param)) {
            reading = projection.readAtBeat(param, read.beat, lastRead.get(param), lateLanes.eligibleLaneIds);
        } else if (lateLanes && time < lateLanes.gateEndTime) {
            openingTime ??= windowOpeningTime();
            if (openingTime < lateLanes.gateEndTime) {
                const current = projection.currentLaneAtBeat(param, read.beat, lateLanes.eligibleLaneIds);
                if (current) {
                    lateLanes.params.add(param);
                    reading = current;
                }
            }
        }
        reading ??= { value: params[param] };
        lastRead.set(param, reading);
        return projection.modulatedValueAtBeat(param, read.beat, reading.value);
    };
}
