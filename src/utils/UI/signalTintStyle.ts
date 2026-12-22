/** The coloured line and faint tint that mark a track colour on sections, chords and markers. */

import { liftSignalColor } from './signalInk';

import type { CSSProperties } from 'react';

/** Carries the lifted colour to the classes below, which mix it with the theme's own tokens. */
export function signalColorStyle(color: string): CSSProperties & { '--signal': string } {
    return { '--signal': liftSignalColor(color) };
}

export const SIGNAL_TEXT_CLASS = 'text-[color:color-mix(in_oklab,var(--signal)_30%,var(--color-text-primary))]';

export const SIGNAL_TINT_CLASS = `bg-[linear-gradient(180deg,color-mix(in_oklab,var(--signal)_26%,var(--color-bg-recess)),var(--color-bg-recess))] ${SIGNAL_TEXT_CLASS}`;

/** Drawn as an inset shadow so the line takes no layout space. */
export const SIGNAL_TOP_LINE_CLASS = 'shadow-[inset_0_1.5px_0_var(--signal)]';

/** For a handle wider than the line: the line is painted and the handle keeps its width. */
export const SIGNAL_LEFT_LINE_CLASS = 'bg-[linear-gradient(90deg,var(--signal)_1.5px,transparent_1.5px)]';
