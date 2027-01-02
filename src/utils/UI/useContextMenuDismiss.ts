import { type RefObject, useEffect } from 'react';

import { isDomNode } from './domRealm';

/**
 * Closes a context menu when the user clicks outside it or presses Escape.
 */
export const useContextMenuDismiss = (ref: RefObject<HTMLDivElement | null>, onClose: () => void): void => {
    useEffect(() => {
        const targetDoc = ref.current?.ownerDocument ?? document;
        const handleClickOutside = (e: MouseEvent) => {
            if (ref.current && isDomNode(e.target) && !ref.current.contains(e.target)) {
                onClose();
            }
        };
        const handleEscape = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                onClose();
            }
        };
        targetDoc.addEventListener('mousedown', handleClickOutside);
        targetDoc.addEventListener('keydown', handleEscape);
        return () => {
            targetDoc.removeEventListener('mousedown', handleClickOutside);
            targetDoc.removeEventListener('keydown', handleEscape);
        };
    }, [ref, onClose]);
};
