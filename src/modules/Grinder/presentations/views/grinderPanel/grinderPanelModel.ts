import { type GrinderAmpModel, type GrinderUiSection } from '../../../models/GrinderPatch';

export const SECTION_TABS: ReadonlyArray<{ id: GrinderUiSection; label: string }> = [
    { id: 'browse', label: 'Presets' },
    { id: 'amp', label: 'Amp' },
    { id: 'drive', label: 'Pedals' },
    { id: 'cab', label: 'Cabinet' },
    { id: 'neural', label: 'Neural' },
    { id: 'lab', label: 'Power & Gate' },
];

export const AMP_MODELS: ReadonlyArray<{
    id: GrinderAmpModel;
    label: string;
    family: string;
    voicing: string;
    tubes: string;
    accent: string;
}> = [
    {
        id: 'clean-twin',
        label: 'Clean Twin',
        family: 'American',
        voicing: 'Headroom, bloom, glass',
        tubes: '6L6',
        accent: 'var(--color-accent-amber)',
    },
    {
        id: 'crunch-jcm',
        label: 'Crunch JCM',
        family: 'British',
        voicing: 'Mid-forward rock bite',
        tubes: 'EL34',
        accent: 'var(--color-accent-orange)',
    },
    {
        id: 'lead-jcm',
        label: 'Lead JCM',
        family: 'British',
        voicing: 'Focused sustain and cut',
        tubes: 'EL34',
        accent: 'var(--color-accent-peach)',
    },
    {
        id: 'ac30-tb',
        label: 'AC30 Top Boost',
        family: 'Class A',
        voicing: 'Chime, sparkle, chew',
        tubes: 'EL84',
        accent: 'var(--color-accent-cyan)',
    },
    {
        id: 'rectifier',
        label: 'Rectifier',
        family: 'Modern',
        voicing: 'Dense low end and grind',
        tubes: '6L6',
        accent: 'var(--color-accent-lavender)',
    },
    {
        id: 'custom',
        label: 'Custom',
        family: 'Lab',
        voicing: 'Open-ended voicing lab',
        tubes: 'Any',
        accent: 'var(--color-accent-orange)',
    },
];

export const STAGE_GRID_CLASSES =
    'grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-3 [&_canvas]:max-w-full';

export function formatValue(value: number, unit = ''): string {
    if (unit === 'dB') {
        return `${value > 0 ? '+' : ''}${value.toFixed(1)} dB`;
    }
    if (unit === 'ms') {
        return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${value.toFixed(0)} ms`;
    }
    if (unit === 'Hz') {
        return value >= 1000 ? `${(value / 1000).toFixed(1)} kHz` : `${value.toFixed(0)} Hz`;
    }
    if (unit === 'kΩ') {
        return value >= 1000 ? `${(value / 1000).toFixed(1)} MΩ` : `${value.toFixed(0)} kΩ`;
    }
    if (unit === '%') {
        return `${value.toFixed(0)}%`;
    }
    return value.toFixed(1);
}

export function toDbPercent(db: number): number {
    return Math.max(0, Math.min(1, (db + 72) / 72));
}
