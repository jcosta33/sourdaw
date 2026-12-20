import { scheduleBuiltinSynthNote } from '../engine/scheduleBuiltinSynthNote';
import { type BuiltinSynthMpeParams, type BuiltinSynthParams } from '../models/BuiltinSynthTypes';
import { type OfflineSumConnector } from '../models/OfflineSumConnector';

export function scheduleNote(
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
): OscillatorNode & { _env: GainNode } {
    return scheduleBuiltinSynthNote({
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
