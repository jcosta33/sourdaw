import { applyRestoredSectionBeats, type SectionBeats } from '../../../models/MarkerSectionBeats';
import { markerStore } from '../../../stores/markerStore';

/**
 * Restores each named section to its exact recorded beat span and, when the
 * document still allows it, its recorded list position. It applies no clamp or
 * minimum length: the inverses of `reorderSection` and `resizeSection` must put
 * back beats and gaps exactly as `describe` captured them.
 *
 * The beats are the inverse's substance and always restore; the slot is
 * best-effort. A section moves to its recorded slot only when that slot's live
 * occupant is itself a named restoration vacating it, as in the closed swap a
 * reorder records. Anything else (a slot the document no longer offers, an
 * occupant that cannot vacate, replay after intervening structural edits)
 * leaves the section at its live position with its beats restored in place, so
 * a refused slot never evicts a section that stays and one slot never carries
 * two restorations.
 */
export function restoreSectionBeats(restorations: ReadonlyArray<SectionBeats>): void {
    const state = markerStore.value;
    if (!state) {
        return;
    }
    const sections = applyRestoredSectionBeats(state.sections, restorations);
    if (!sections) {
        return;
    }
    markerStore.set({ ...state, sections });
}
