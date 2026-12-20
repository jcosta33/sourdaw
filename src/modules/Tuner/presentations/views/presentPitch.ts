import type { TunerState } from '../../models/TunerState';

// Match the detector's f32 acceptance comparison.
const CONFIDENCE_FLOOR = Math.fround(0.3);

function isEligible({ active, confidence, cents, frequency }: TunerState): boolean {
    return (
        active &&
        Number.isFinite(confidence) &&
        confidence > CONFIDENCE_FLOOR &&
        Number.isFinite(cents) &&
        Number.isFinite(frequency) &&
        frequency > 0
    );
}

function describePitchTone(cents: number) {
    const absolute = Math.abs(cents);
    if (absolute <= 2) {
        return {
            direction: 'center',
            toneColor: 'text-[var(--color-accent-mint)]',
            centerGlow: 'rgba(52,220,160,0.18)',
        };
    }
    const direction = cents > 0 ? 'sharp' : 'flat';
    if (absolute <= 10) {
        return { direction, toneColor: 'text-[var(--color-state-warning)]', centerGlow: 'rgba(255,210,30,0.16)' };
    }
    return { direction, toneColor: 'text-[var(--color-state-danger)]', centerGlow: 'rgba(255,100,100,0.14)' };
}

export function presentPitch(state: TunerState) {
    const { active, confidence, cents, frequency, noteName, octave } = state;
    const alpha = Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0;
    const confidenceText = Number.isFinite(confidence) ? `${Math.round(alpha * 100)}%` : '—';
    if (!isEligible(state)) {
        return {
            alpha,
            confidenceText,
            reliable: false as const,
            unavailableMessage: active ? 'Pitch uncertain' : 'Waiting for pitch',
            toneColor: 'text-text-secondary',
            centerGlow: 'rgba(255,255,255,0.06)',
            centsText: '—',
            frequencyText: '—',
        };
    }
    const { direction, toneColor, centerGlow } = describePitchTone(cents);
    const summary = `${noteName}${octave}, ${direction}`;
    const detail = direction === 'center' ? summary : `${summary} ${Math.abs(cents).toFixed(0)} cents`;
    return {
        alpha,
        confidenceText,
        reliable: true as const,
        toneColor,
        centerGlow,
        centsText: `${cents >= 0 ? '+' : ''}${cents.toFixed(1)}`,
        frequencyText: `${frequency.toFixed(1)} Hz`,
        summary,
        detail,
    };
}
