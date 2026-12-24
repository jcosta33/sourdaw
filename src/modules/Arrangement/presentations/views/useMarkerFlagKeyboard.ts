import { type KeyboardEvent, type RefObject } from 'react';

import { createMusicalPositionProjector } from '#/modules/Transport/useCases';
import { focusWithoutTabStop } from '#/utils/UI/focusWithoutTabStop';
import { useAnnouncement } from '#/utils/UI/useAnnouncement';

import { type Marker } from '../../models/Marker';
import { setScrollX } from '../../stores/timelineViewStore';

import { getFocusTarget, handleHeaderItemKey } from './headerItemKeys';
import {
    describeMarkerPosition,
    moveMarkerFlag,
    readMarkerBeat,
    removeMarkerFlag,
    renameMarkerFlag,
} from './markerFlagActions';
import { RULER_CLOTH_WIDTH, RULER_POLE_WIDTH, type RulerFlag, sortMarkersByBeat } from './rulerFlagLayout';
import { useBeatMoves } from './useBeatMoves';
import { useItemFocus } from './useItemFocus';
import { type RulerMarkerFlagsModel } from './useRulerMarkerFlags';

/** Room left beside a flag scrolled into view. */
const REVEAL_MARGIN_PX = 24;
export const FLAG_REACH_PX = RULER_POLE_WIDTH + RULER_CLOTH_WIDTH;

type MarkerFlagKeyboardInput = {
    model: RulerMarkerFlagsModel;
    surfaceRef: RefObject<HTMLDivElement | null>;
    pixelsPerBeat: number;
    scrollX: number;
    onMenu: (markerId: string, x: number, y: number) => void;
};

/** The flags as one tab stop: what a key on one does, what scrolls into view and where focus goes. */
export const useMarkerFlagKeyboard = ({
    model,
    surfaceRef,
    pixelsPerBeat,
    scrollX,
    onMenu,
}: MarkerFlagKeyboardInput) => {
    const { markers, viewWidth } = model;
    const { announcement, announce } = useAnnouncement();
    const { registerButton, requestFocus } = useItemFocus();
    const moveToNextBeat = useBeatMoves({ read: readMarkerBeat, write: moveMarkerFlag });

    const reveal = (beat: number): void => {
        const contentX = beat * pixelsPerBeat;
        const poleX = contentX - scrollX;
        if (poleX < 0) {
            setScrollX(contentX - REVEAL_MARGIN_PX);
        } else if (poleX + FLAG_REACH_PX > viewWidth) {
            setScrollX(contentX + FLAG_REACH_PX + REVEAL_MARGIN_PX - viewWidth);
        }
    };

    const focusFlag = (marker: Marker): void => {
        reveal(marker.beat);
        model.setActiveId(marker.id);
        requestFocus(marker.id);
    };

    const moveByBeat = async (marker: Marker, step: -1 | 1): Promise<void> => {
        const beat = await moveToNextBeat(marker.id, step);
        if (beat === null) {
            return;
        }
        focusFlag({ ...marker, beat });
        const position = describeMarkerPosition(beat, createMusicalPositionProjector());
        announce(`${marker.name} moved to ${position}`);
    };

    const deleteMarker = async (markerId: string, moveFocus: boolean): Promise<void> => {
        const ordered = sortMarkersByBeat(markers);
        const index = ordered.findIndex((marker) => marker.id === markerId);
        const marker = ordered[index];
        if (!marker || !(await removeMarkerFlag(markerId))) {
            return;
        }
        announce(`${marker.name} deleted`);
        if (!moveFocus) {
            return;
        }
        const neighbour = ordered[index + 1] ?? ordered[index - 1];
        if (neighbour) {
            focusFlag(neighbour);
            return;
        }
        focusWithoutTabStop(surfaceRef.current);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, marker: Marker): void => {
        handleHeaderItemKey(event, {
            focus: (to) => {
                const target = getFocusTarget(sortMarkersByBeat(markers), marker.id, to);
                if (target) {
                    focusFlag(target);
                }
            },
            move: (step) => void moveByBeat(marker, step),
            rename: () => model.startRename(marker.id, true),
            remove: () => void deleteMarker(marker.id, true),
            openMenu: (x, y) => onMenu(marker.id, x, y),
        });
    };

    const handleFocus = (flag: RulerFlag, marker: Marker): void => {
        model.setActiveId(flag.id);
        const isOutOfView = flag.poleX + FLAG_REACH_PX < 0 || flag.poleX > viewWidth;
        if (isOutOfView) {
            reveal(marker.beat);
        }
    };

    const finishRename = (marker: Marker, name: string | null, returnFocus: boolean): void => {
        if (name !== null) {
            renameMarkerFlag(marker.id, name);
        }
        model.endRename();
        if (returnFocus && model.isNamedFromKeyboard) {
            focusFlag(marker);
        }
    };

    return { announcement, registerButton, handleKeyDown, handleFocus, finishRename, deleteMarker };
};
