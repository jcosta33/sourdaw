import { type ForwardedLivePedal } from './forwardedLivePedalState';

export function forwardedLivePedalKey(pedal: ForwardedLivePedal): string {
    return `${pedal.trackId}\u0000${pedal.deviceId}\u0000${pedal.channel}\u0000${pedal.controller}`;
}
