import { useLayoutEffect, useRef } from 'react';

import { focusWithoutTabStop } from '#/utils/UI/focusWithoutTabStop';

import { type ArrangementSection } from '../../models/Marker';

type SectionFocusRecoveryInput = {
    /** The sections in the order they stand. */
    ordered: readonly ArrangementSection[];
    barElement: HTMLElement | null;
    /** Where focus goes when the last section, which held it, takes the row with it. */
    focusAfterCollapse: (() => void) | undefined;
    focusSection: (section: ArrangementSection) => void;
};

/** Which section holds focus, and where it goes when that section goes. */
export const useSectionFocusRecovery = ({
    ordered,
    barElement,
    focusAfterCollapse,
    focusSection,
}: SectionFocusRecoveryInput) => {
    /** The section whose button, menu or name field has focus. */
    const focusOwnerRef = useRef<string | null>(null);
    /** A section being deleted by pointer, whose focus moves to no neighbour. */
    const unrecoveredRef = useRef<string | null>(null);
    /** The order at the last render, to find the neighbour of a section that has since gone. */
    const lastOrderRef = useRef<string[]>([]);

    // Delete, undo and a collaborator can all take the focused section away; focus moves on from it.
    useLayoutEffect(() => {
        const lastOrder = lastOrderRef.current;
        lastOrderRef.current = ordered.map((section) => section.id);
        const owner = focusOwnerRef.current;
        if (owner === null || ordered.some((section) => section.id === owner)) {
            return;
        }
        focusOwnerRef.current = null;
        if (owner === unrecoveredRef.current) {
            return;
        }
        if (document.activeElement !== null && document.activeElement !== document.body) {
            return;
        }
        const index = lastOrder.indexOf(owner);
        const nearest = [...lastOrder.slice(index + 1), ...lastOrder.slice(0, index).reverse()];
        const neighbour = nearest
            .map((id) => ordered.find((section) => section.id === id))
            .find((section) => section !== undefined);
        if (neighbour) {
            focusSection(neighbour);
        } else if (focusAfterCollapse) {
            focusAfterCollapse();
        } else {
            focusWithoutTabStop(barElement);
        }
    });

    return {
        ownFocus: (sectionId: string): void => {
            focusOwnerRef.current = sectionId;
        },
        releaseFocus: (): void => {
            focusOwnerRef.current = null;
        },
        /** Should this section go while it is named here, focus moves to no neighbour; null names none. */
        setUnrecovered: (sectionId: string | null): void => {
            unrecoveredRef.current = sectionId;
        },
    };
};
