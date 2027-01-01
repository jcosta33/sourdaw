import { type RefObject } from 'react';

import { useItemFocusRecovery } from '#/components/useItemFocusRecovery';
import { focusWithoutTabStop } from '#/utils/UI/focusWithoutTabStop';

import { type Marker } from '../../models/Marker';
import { setScrollX } from '../../stores/timelineViewStore';

import { RULER_CLOTH_WIDTH, RULER_POLE_WIDTH, sortMarkersByBeat } from './rulerFlagLayout';
import { useItemFocus } from './useItemFocus';
import { type RulerMarkerFlagsModel } from './useRulerMarkerFlags';

/** Room left beside a flag scrolled into view. */
const REVEAL_MARGIN_PX = 24;
export const FLAG_REACH_PX = RULER_POLE_WIDTH + RULER_CLOTH_WIDTH;

/** The scroll that brings the flag on a beat into view; null when it already is. */
function getRevealScrollX(beat: number, pixelsPerBeat: number, scrollX: number, viewWidth: number): number | null {
    const contentX = beat * pixelsPerBeat;
    const poleX = contentX - scrollX;
    if (poleX < 0) {
        return contentX - REVEAL_MARGIN_PX;
    }
    if (poleX + FLAG_REACH_PX > viewWidth) {
        return contentX + FLAG_REACH_PX + REVEAL_MARGIN_PX - viewWidth;
    }
    return null;
}

type MarkerFlagFocusInput = {
    model: RulerMarkerFlagsModel;
    surfaceRef: RefObject<HTMLDivElement | null>;
    pixelsPerBeat: number;
    scrollX: number;
};

/** Where the focus of the flags goes, and what scrolls into view with it. */
export const useMarkerFlagFocus = ({ model, surfaceRef, pixelsPerBeat, scrollX }: MarkerFlagFocusInput) => {
    const { markers, viewWidth } = model;
    const { registerButton, requestFocus } = useItemFocus();

    const reveal = (beat: number): void => {
        const revealed = getRevealScrollX(beat, pixelsPerBeat, scrollX, viewWidth);
        if (revealed !== null) {
            setScrollX(revealed);
        }
    };

    const focusFlag = (marker: Marker): void => {
        reveal(marker.beat);
        model.setActiveId(marker.id);
        requestFocus(marker.id);
    };

    const focusRuler = (): void => focusWithoutTabStop(surfaceRef.current);

    const focusFlagOrRuler = (marker: Marker | undefined): void => {
        if (marker) {
            focusFlag(marker);
            return;
        }
        focusRuler();
    };

    // After useItemFocus, so that a requested focus lands before a lost one is looked for.
    const { ownFocus, releaseFocus, releaseFocusOnBlur } = useItemFocusRecovery({
        orderedIds: sortMarkersByBeat(markers).map((marker) => marker.id),
        focusItem: (markerId) => {
            const marker = markers.find((candidate) => candidate.id === markerId);
            if (marker) {
                focusFlag(marker);
            }
        },
        focusAfterLast: focusRuler,
    });

    return { registerButton, reveal, focusFlag, focusFlagOrRuler, ownFocus, releaseFocus, releaseFocusOnBlur };
};
