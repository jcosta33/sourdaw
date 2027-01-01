/** A press outside the open chord menu or chord picker closes it. */

import { type Dispatch, type RefObject, type SetStateAction, useEffect } from 'react';

import { type ContextMenuState, PICKER_SELECTOR } from './chordTrackModel';

type OutsidePressTargets = {
    menuRef: RefObject<HTMLDivElement | null>;
    addRef: RefObject<HTMLDivElement | null>;
    isOpen: boolean;
    setContextMenu: Dispatch<SetStateAction<ContextMenuState>>;
    setShowAddMenu: Dispatch<SetStateAction<boolean>>;
};

export const useChordOutsidePress = ({
    menuRef,
    addRef,
    isOpen,
    setContextMenu,
    setShowAddMenu,
}: OutsidePressTargets): void => {
    useEffect(() => {
        if (!isOpen) {
            return () => {};
        }
        const handlePress = (event: globalThis.MouseEvent): void => {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
                setContextMenu({ kind: 'none' });
            }
            // The picker is not inside the controls that opened it, so a press in it is told by its mark.
            const isInPicker = event.target instanceof Element && event.target.closest(PICKER_SELECTOR) !== null;
            if (!isInPicker && addRef.current && !addRef.current.contains(event.target as Node)) {
                setShowAddMenu(false);
            }
        };
        window.addEventListener('mousedown', handlePress);
        return () => window.removeEventListener('mousedown', handlePress);
    }, [menuRef, addRef, isOpen, setContextMenu, setShowAddMenu]);
};
