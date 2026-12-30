import { RULER_HEIGHT, getPianoRollRowAtY, getVisiblePitches } from '../../helpers/pianoRollConstants';
import { type PianoRollPointed } from '../../helpers/pianoRollPointedSignal';
import { type PianoRollNoteHit } from '../../renderers/pianoRoll/pianoRollGeometry';

import { type PianoRollInteractionContext } from './interactionModel';

/** The ruler stays at the top of the view, so it covers whatever row has scrolled under it. */
export function isUnderRuler(ctx: PianoRollInteractionContext, rawY: number): boolean {
    return rawY < (ctx.args.scrollRef.current?.scrollTop ?? 0) + RULER_HEIGHT;
}

export function resolvePointed(
    ctx: PianoRollInteractionContext,
    rawY: number,
    hit: PianoRollNoteHit | null
): PianoRollPointed | null {
    if (hit) {
        return { pitch: hit.note.pitch, noteId: hit.note.id };
    }
    const { args } = ctx;
    const visiblePitches = getVisiblePitches(args.scaleType, args.scaleRoot, args.isFolded);
    const row = getPianoRollRowAtY(rawY, visiblePitches.length, args.rowHeight);
    if (row === null) {
        return null;
    }
    const pitch = visiblePitches[row];
    if (pitch === undefined) {
        return null;
    }
    return { pitch, noteId: null };
}

/** During a drag the pointed row follows the pointer while the dragged note stays the pointed one. */
export function pointDraggedRow(ctx: PianoRollInteractionContext, rawY: number, noteId: string | null): void {
    const row = resolvePointed(ctx, rawY, null);
    if (row) {
        ctx.args.pointed.set({ pitch: row.pitch, noteId });
    }
}
