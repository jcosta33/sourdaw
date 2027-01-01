import { type AudioGraphParameterTarget } from '../../models/AudioGraphBackend';

export function liveAutomationTargetKey(target: AudioGraphParameterTarget): string {
    if (target.kind === 'device-parameter') {
        return JSON.stringify([target.kind, target.trackId, target.deviceId, target.parameterId]);
    }
    if (target.kind === 'track-send-level' || target.kind === 'track-send-solo-gate') {
        return JSON.stringify([target.kind, target.trackId, target.busId]);
    }
    if (target.kind === 'vca-fader') {
        return JSON.stringify([target.kind, target.vcaId]);
    }
    return JSON.stringify([target.kind, target.trackId]);
}
