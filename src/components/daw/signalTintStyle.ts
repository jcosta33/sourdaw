/** The classes that mark a track, section or layer colour on the bands, lines and text drawn with it. */

import type { CSSProperties } from 'react';

import { liftSignalColor } from '#/utils/UI/signalInk';

/** Carries the lifted colour to the classes below, which mix it with the theme's own tokens. */
export function signalColorStyle(color: string): CSSProperties & { '--signal': string } {
    return { '--signal': liftSignalColor(color) };
}

const SIGNAL_TEXT_CLASS = 'text-[color:color-mix(in_oklab,var(--signal)_30%,var(--color-text-primary))]';

export const SIGNAL_TINT_CLASS = `bg-[linear-gradient(180deg,color-mix(in_oklab,var(--signal)_26%,var(--color-bg-recess)),var(--color-bg-recess))] ${SIGNAL_TEXT_CLASS}`;

export const SIGNAL_SECTION_INK_CLASS =
    'text-[color:color-mix(in_oklab,var(--signal)_30%,var(--color-timeline-section-ink))]';

/** The ink, tint and top line of a section's box. `--signal-tint-base` replaces its opaque ground. */
export const SIGNAL_SECTION_TINT_CLASS = `${SIGNAL_SECTION_INK_CLASS} bg-[linear-gradient(180deg,color-mix(in_oklab,var(--signal)_26%,var(--signal-tint-base,var(--color-timeline-section-base))),var(--signal-tint-base,var(--color-timeline-section-base)))] shadow-[inset_0_1.5px_color-mix(in_oklab,var(--signal)_var(--timeline-section-line-mix),var(--color-timeline-section-line))]`;

/** A see-through ground for the section tint, for bands that can overlap: what lies beneath stays visible. */
export const SIGNAL_SHEER_BASE_CLASS =
    '[--signal-tint-base:color-mix(in_oklab,var(--color-timeline-section-base)_80%,transparent)]';

/** Drawn as an inset shadow so the line takes no layout space. Each theme says how far it keeps the colour. */
export const SIGNAL_TOP_LINE_CLASS =
    'shadow-[inset_0_1.5px_0_color-mix(in_oklab,var(--signal)_var(--signal-top-line-mix),var(--color-timeline-section-line))]';
