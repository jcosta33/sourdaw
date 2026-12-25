import { type KeyboardEvent, type RefObject } from 'react';

import { createMusicalPositionProjector } from '#/modules/Transport/useCases';
import { useAnnouncement } from '#/utils/UI/useAnnouncement';

import { type Marker } from '../../models/Marker';

import { getFocusTarget, handleHeaderItemKey } from './headerItemKeys';
import {
    describeMarkerPosition,
    moveMarkerFlag,
    readMarkerBeat,
    removeMarkerFlag,
    renameMarkerFlag,
} from './markerFlagActions';
import { type RulerFlag, sortMarkersByBeat } from './rulerFlagLayout';
import { useBeatMoves } from './useBeatMoves';
import { type NameEditEnding } from './useItemFocusRecovery';
import { FLAG_REACH_PX, useMarkerFlagFocus } from './useMarkerFlagFocus';
import { type RulerMarkerFlagsModel } from './useRulerMarkerFlags';

/** A marker, and the one that takes its focus once it is gone: the next by beat, else the previous. */
function findMarkerAndNeighbour(markers: readonly Marker[], markerId: string) {
    const ordered = sortMarkersByBeat(markers);
    const index = ordered.findIndex((marker) => marker.id === markerId);
    const marker = ordered[index];
    return { marker, neighbour: marker ? (ordered[index + 1] ?? ordered[index - 1]) : undefined };
}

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
    const focus = useMarkerFlagFocus({ model, surfaceRef, pixelsPerBeat, scrollX });
    const { registerButton, reveal, focusFlag, focusFlagOrRuler, ownFocus, releaseFocus, releaseFocusOnBlur } = focus;
    const moveToNextBeat = useBeatMoves({ read: readMarkerBeat, write: moveMarkerFlag });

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
        const { marker, neighbour } = findMarkerAndNeighbour(markers, markerId);
        if (!marker || !(await removeMarkerFlag(markerId))) {
            return;
        }
        announce(`${marker.name} deleted`);
        if (moveFocus) {
            focusFlagOrRuler(neighbour);
        }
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
        ownFocus(marker.id);
        model.setActiveId(flag.id);
        const isOutOfView = flag.poleX + FLAG_REACH_PX < 0 || flag.poleX > viewWidth;
        if (isOutOfView) {
            reveal(marker.beat);
        }
    };

    const finishRename = (marker: Marker, name: string | null, ending: NameEditEnding): void => {
        if (name !== null) {
            renameMarkerFlag(marker.id, name);
        }
        model.endRename();
        // Where only the window lost the focus, the flag takes over from its field and stays the owner.
        if (ending !== 'window-blur') {
            releaseFocus();
        }
        if (ending === 'window-blur' || (ending === 'key' && model.isNamedFromKeyboard)) {
            focusFlag(marker);
        }
    };

    return {
        announcement,
        registerButton,
        handleKeyDown,
        handleFocus,
        finishRename,
        deleteMarker,
        /** The flag's menu and name field keep it as the one holding the focus. */
        holdFocus: ownFocus,
        releaseFocus,
        releaseFocusOnBlur,
    };
};
