/** The coloured line and faint tint that mark a track colour on sections, chords and markers. */

import type { CSSProperties } from 'react';

import { liftSignalColor } from '#/utils/UI/signalInk';

/** Carries the lifted colour to the classes below, which mix it with the theme's own tokens. */
export function signalColorStyle(color: string): CSSProperties & { '--signal': string } {
    return { '--signal': liftSignalColor(color) };
}

export const SIGNAL_TEXT_CLASS = 'text-[color:color-mix(in_oklab,var(--signal)_30%,var(--color-text-primary))]';

export const SIGNAL_TINT_CLASS = `bg-[linear-gradient(180deg,color-mix(in_oklab,var(--signal)_26%,var(--color-bg-recess)),var(--color-bg-recess))] ${SIGNAL_TEXT_CLASS}`;

/** The same tint without an opaque base, for bands that can overlap: what lies beneath stays visible. */
export const SIGNAL_SHEER_TINT_CLASS =
    'bg-[linear-gradient(180deg,color-mix(in_oklab,var(--signal)_26%,transparent),transparent)]';

/** Drawn as an inset shadow so the line takes no layout space. Each theme says how far it keeps the colour. */
export const SIGNAL_TOP_LINE_CLASS =
    'shadow-[inset_0_1.5px_0_color-mix(in_oklab,var(--signal)_var(--signal-top-line-mix),var(--color-timeline-section-line))]';
