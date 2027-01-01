import type { TunerState } from '../../models/TunerState';
import { classifyNeedleZone, formatSignedCents, type NeedleZone } from '../components/needleHistoryModel';

// Match the detector's f32 acceptance comparison.
const CONFIDENCE_FLOOR = Math.fround(0.3);

const ZONE_COLOR_VARS: Record<NeedleZone, string> = {
    tight: 'var(--color-device-scoring)',
    usable: 'var(--color-part-amber)',
    far: 'var(--color-part-red)',
};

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

function describePitchDirection(cents: number): 'center' | 'sharp' | 'flat' {
    if (Math.abs(cents) <= 2) {
        return 'center';
    }
    return cents > 0 ? 'sharp' : 'flat';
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
            zone: 'far' as NeedleZone,
            zoneColor: 'var(--color-text-secondary)',
            centsText: '—',
            frequencyText: '—',
        };
    }
    const zone = classifyNeedleZone(cents);
    const direction = describePitchDirection(cents);
    const summary = `${noteName}${octave}, ${direction}`;
    const detail = direction === 'center' ? summary : `${summary} ${Math.abs(cents).toFixed(0)} cents`;
    return {
        alpha,
        confidenceText,
        reliable: true as const,
        zone,
        zoneColor: ZONE_COLOR_VARS[zone],
        centsText: formatSignedCents(cents),
        frequencyText: `${frequency.toFixed(1)} Hz`,
        summary,
        detail,
    };
}
