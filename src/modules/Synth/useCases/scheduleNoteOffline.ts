import { scheduleBuiltinSynthNoteOffline } from '../engine/scheduleBuiltinSynthNoteOffline';
import { type BuiltinSynthMpeParams, type BuiltinSynthParams } from '../models/BuiltinSynthTypes';
import { type OfflineSumConnector } from '../models/OfflineSumConnector';

export function scheduleNoteOffline(
    ctx: BaseAudioContext,
    destination: AudioNode,
    pitch: number,
    startTime: number,
    duration: number,
    velocity: number,
    params: BuiltinSynthParams,
    mpe?: BuiltinSynthMpeParams,
    clipGain: number = 1.0,
    connectSum?: OfflineSumConnector
): void {
    scheduleBuiltinSynthNoteOffline({
        ctx,
        destination,
        pitch,
        startTime,
        duration,
        velocity,
        params,
        mpe,
        clipGain,
        connectSum,
    });
}
