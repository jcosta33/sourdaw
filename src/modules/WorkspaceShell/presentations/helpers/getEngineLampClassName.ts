import { cn } from '#/utils/Styles/cn';

import { type EngineTone } from './describeEngineIndicator';

// `daw-led` seats the lamp on the dark socket light needs to read it, with no glow.
const LAMP_TONE_CLASS_NAMES: Record<EngineTone, string> = {
    muted: '[--lamp:var(--color-text-tertiary)]',
    success: '[--lamp:var(--color-lamp-play)]',
    warning: '[--lamp:var(--color-state-warning)]',
    danger: '[--lamp:var(--color-state-danger)]',
};

export function getEngineLampClassName(tone: EngineTone): string {
    return cn('daw-led size-1.5 shrink-0 rounded-full', LAMP_TONE_CLASS_NAMES[tone]);
}
