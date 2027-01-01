import { readSoloWithheldPadIndexes } from '#/modules/AudioEngine/useCases';

/** Whether a played key may start this pad: one of the kit's sixteen that solo does not withhold. */
export function startsToasterPad(deviceId: string, pad: number): boolean {
    return pad >= 0 && pad < 16 && !readSoloWithheldPadIndexes(deviceId).has(pad);
}
