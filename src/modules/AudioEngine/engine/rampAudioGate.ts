/** Time constant of the carrier gate's glide — short enough to be a gate, long enough not to click. */
export const CARRIER_GATE_RAMP_SEC = 0.005;

/** Ten time constants, where an exponential approach is closer than any sample can represent. */
export const CARRIER_GATE_LANDING_SEC = 0.05;

/**
 * Re-anchor a gate AudioParam at its live value, glide exponentially toward
 * `target`, and land on `target` exactly once ten time constants pass so a
 * correlated copy reaches true zero and a released strip reaches true unity.
 */
export function rampAudioGate(gate: AudioParam, target: number, now: number): void {
    gate.cancelScheduledValues(now);
    gate.setValueAtTime(gate.value, now);
    gate.setTargetAtTime(target, now, CARRIER_GATE_RAMP_SEC);
    gate.setValueAtTime(target, now + CARRIER_GATE_LANDING_SEC);
}

/**
 * Transition `carrierGate` across send-audition solo edges without opening a
 * dry transient window between `preFaderTap` and `carrierGate`.
 */
export function transitionSoloCarrierGate(params: {
    gate: AudioParam;
    now: number;
    wasSoloGated: boolean;
    gated: boolean;
    wasDirectOutputMuted: boolean;
    directOutputMuted: boolean;
    nativeCarried: boolean;
}): void {
    const { gate, now, wasSoloGated, gated, wasDirectOutputMuted, directOutputMuted, nativeCarried } = params;
    const target = nativeCarried || directOutputMuted ? 0 : 1;
    if (wasSoloGated && !gated && directOutputMuted) {
        gate.cancelScheduledValues(now);
        gate.setValueAtTime(0, now);
        return;
    }
    if (!wasSoloGated && gated && wasDirectOutputMuted && target === 1) {
        gate.cancelScheduledValues(now);
        gate.setValueAtTime(0, now);
        gate.setValueAtTime(1, now + CARRIER_GATE_LANDING_SEC);
        return;
    }
    rampAudioGate(gate, target, now);
}
