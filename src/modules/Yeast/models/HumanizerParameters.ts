type HumanizerParameters = { timingMeanMs: number; timingSigmaMs: number; velSigma: number };

const PRESETS: readonly HumanizerParameters[] = [
    { timingMeanMs: 0, timingSigmaMs: 3, velSigma: 5 },
    { timingMeanMs: 0, timingSigmaMs: 10, velSigma: 10 },
    { timingMeanMs: 2, timingSigmaMs: 18, velSigma: 15 },
    { timingMeanMs: -5, timingSigmaMs: 6, velSigma: 5 },
    { timingMeanMs: 8, timingSigmaMs: 5, velSigma: 5 },
];

const DEFAULT_PARAMETERS: HumanizerParameters = { timingMeanMs: 0, timingSigmaMs: 5, velSigma: 8 };

export function createHumanizerParameters(): HumanizerParameters {
    return {
        timingMeanMs: DEFAULT_PARAMETERS.timingMeanMs,
        timingSigmaMs: DEFAULT_PARAMETERS.timingSigmaMs,
        velSigma: DEFAULT_PARAMETERS.velSigma,
    };
}

export function resetHumanizerParameters(state: HumanizerParameters): void {
    Object.assign(state, DEFAULT_PARAMETERS);
}

export function resolveHumanizerPreset(value: number): HumanizerParameters | undefined {
    return PRESETS[Math.round(value)];
}

export function applyHumanizerParameter(state: HumanizerParameters, name: string, value: number): void {
    if (name === 'timing_mean_ms') {
        state.timingMeanMs = Math.max(-30, Math.min(30, value));
    } else if (name === 'timing_sigma_ms') {
        state.timingSigmaMs = Math.max(0, Math.min(30, value));
    } else if (name === 'vel_sigma') {
        state.velSigma = Math.max(0, Math.min(30, value));
    } else if (name === 'preset') {
        const preset = resolveHumanizerPreset(value);
        if (preset) {
            Object.assign(state, preset);
        }
    }
}

export function readEffectiveHumanizerParameters(params: Readonly<Record<string, number>> = {}) {
    const state = createHumanizerParameters();
    for (const [name, value] of Object.entries(params)) {
        applyHumanizerParameter(state, name, value);
    }
    return { timing_mean_ms: state.timingMeanMs, timing_sigma_ms: state.timingSigmaMs, vel_sigma: state.velSigma };
}
