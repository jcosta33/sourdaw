export type KnobTone =
    | 'neutral'
    | 'amber'
    | 'cyan'
    | 'peach'
    | 'lavender'
    | 'mint'
    | 'steel'
    | 'danger'
    | 'rose'
    | 'indigo'
    | 'sage'
    | 'copper'
    | 'gluten'
    | 'fermenter'
    | 'toaster';

export const KNOB_TONE_COLORS: Record<KnobTone, string> = {
    neutral: 'var(--color-text-tertiary)',
    amber: 'var(--color-accent-amber)',
    cyan: 'var(--color-accent-cyan)',
    peach: 'var(--color-accent-peach)',
    lavender: 'var(--color-accent-lavender)',
    mint: 'var(--color-accent-mint)',
    steel: 'var(--color-accent-steel)',
    danger: 'var(--color-state-danger)',
    rose: 'var(--color-accent-rose)',
    indigo: 'var(--color-accent-indigo)',
    sage: 'var(--color-accent-sage)',
    copper: 'var(--color-accent-copper)',
    gluten: 'var(--color-device-gluten)',
    fermenter: 'var(--color-device-fermenter)',
    toaster: 'var(--color-device-toaster)',
};
