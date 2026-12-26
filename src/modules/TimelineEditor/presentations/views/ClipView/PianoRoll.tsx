/**
 * PianoRoll — MIDI note editor with canvas rendering, drag gestures,
 * step input, chord stamping, paint mode, lasso selection, and context menu.
 *
 * Composed from:
 * - pianoRollConstants.ts       (shared constants, types, pure helpers)
 * - usePianoRollRenderer.ts     (Canvas 2D drawing hook)
 * - usePianoRollInteractions.ts (mouse/keyboard gesture hook)
 * - PianoRollToolbar.tsx        (toolbar controls — pure component)
 * - PianoRollContextMenu.tsx    (right-click menu — view component)
 */
import { type ReactElement } from 'react';

import { PianoRollView } from './pianoRoll/PianoRollView';
import { type PianoRollProps, usePianoRollViewSurface } from './pianoRoll/usePianoRollViewSurface';

export const PianoRoll = (props: PianoRollProps): ReactElement => {
    const surface = usePianoRollViewSurface(props);
    return <PianoRollView surface={surface} />;
};
