import { quantiseSuspendFrame } from './quantiseSuspendFrame';

export function resolveOfflineSuspendPoint(time: number, sampleRate: number): { time: number; frame: number } {
    const requestFrame = Math.max(0, Math.round(time * sampleRate));
    const suspendTime = requestFrame / sampleRate;
    // Blink truncates this exact double before rounding up to a quantum.
    const contextFrame = Math.trunc(suspendTime * sampleRate);
    return { time: suspendTime, frame: quantiseSuspendFrame(contextFrame) };
}
