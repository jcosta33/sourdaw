import { cn } from '#/utils/Styles/cn';

import { type EngineTone } from './describeEngineIndicator';

// `daw-led` seats the lamp on the dark socket light needs to read it, with no glow. Light's state colours are
// dark inks, so those two are relit for the socket, as a LED relights its accent.
const LAMP_TONE_CLASS_NAMES: Record<EngineTone, string> = {
    muted: '[--lamp:var(--color-text-tertiary)]',
    success: '[--lamp:var(--color-lamp-play)]',
    warning: 'daw-lamp-tone [--key-light:var(--color-state-warning)]',
    danger: 'daw-lamp-tone [--key-light:var(--color-state-danger)]',
};

export function getEngineLampClassName(tone: EngineTone): string {
    return cn('daw-led size-1 shrink-0 rounded-full', LAMP_TONE_CLASS_NAMES[tone]);
}
