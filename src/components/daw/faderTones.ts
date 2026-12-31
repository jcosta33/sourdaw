export type FaderTone =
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
    | 'copper';

/**
 * The colour of the cap's line. The default tone keeps the line the cap is made with; another tone is a tint
 * of white, because the accents themselves fall under 3:1 on the copper.
 */
export const FADER_TONE_CLASS_NAMES: Record<FaderTone, string> = {
    neutral: '[--fader-line:color-mix(in_srgb,var(--color-cap-pointer)_25%,white)]',
    amber: '[--fader-line:color-mix(in_srgb,var(--color-accent-amber)_25%,white)]',
    cyan: '',
    peach: '[--fader-line:color-mix(in_srgb,var(--color-accent-peach)_25%,white)]',
    lavender: '[--fader-line:color-mix(in_srgb,var(--color-accent-lavender)_25%,white)]',
    mint: '[--fader-line:color-mix(in_srgb,var(--color-accent-mint)_25%,white)]',
    steel: '[--fader-line:color-mix(in_srgb,var(--color-accent-steel)_25%,white)]',
    danger: '[--fader-line:color-mix(in_srgb,var(--color-state-danger)_25%,white)]',
    rose: '[--fader-line:color-mix(in_srgb,var(--color-accent-rose)_25%,white)]',
    indigo: '[--fader-line:color-mix(in_srgb,var(--color-accent-indigo)_25%,white)]',
    sage: '[--fader-line:color-mix(in_srgb,var(--color-accent-sage)_25%,white)]',
    copper: '[--fader-line:color-mix(in_srgb,var(--color-accent-copper)_25%,white)]',
};
