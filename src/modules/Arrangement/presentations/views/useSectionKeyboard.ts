import { type FocusEvent, type KeyboardEvent, type RefObject, useState } from 'react';

import { focusWithoutTabStop } from '#/utils/UI/focusWithoutTabStop';

import { type ArrangementSection } from '../../models/Marker';
import { setScrollX } from '../../stores/timelineViewStore';

import { getFocusTarget, handleHeaderItemKey } from './headerItemKeys';
import { useItemFocus } from './useItemFocus';
import { useItemFocusRecovery } from './useItemFocusRecovery';
import { useSectionCommands } from './useSectionCommands';

/** Room left beside a section scrolled into view. */
const REVEAL_MARGIN_PX = 24;

type SectionView = { pixelsPerBeat: number; scrollX: number; viewWidth: number };

const isSectionInView = (section: ArrangementSection, { pixelsPerBeat, scrollX, viewWidth }: SectionView): boolean =>
    section.endBeat * pixelsPerBeat > scrollX && section.startBeat * pixelsPerBeat - scrollX < viewWidth;

/** Scrolls a section that is out of view into it. */
function revealSection(section: ArrangementSection, view: SectionView): void {
    if (isSectionInView(section, view)) {
        return;
    }
    const { pixelsPerBeat, scrollX, viewWidth } = view;
    const startX = section.startBeat * pixelsPerBeat;
    if (startX < scrollX) {
        setScrollX(startX - REVEAL_MARGIN_PX);
        return;
    }
    const endInViewScroll = section.endBeat * pixelsPerBeat + REVEAL_MARGIN_PX - viewWidth;
    setScrollX(Math.min(startX - REVEAL_MARGIN_PX, endInViewScroll));
}

/** Where the focus goes once no section is left to take it. */
function focusPastSections(focusAfterCollapse: (() => void) | undefined, barRef: RefObject<HTMLElement | null>): void {
    if (focusAfterCollapse) {
        focusAfterCollapse();
        return;
    }
    focusWithoutTabStop(barRef.current);
}

type SectionKeyboardInput = {
    sections: readonly ArrangementSection[];
    pixelsPerBeat: number;
    scrollX: number;
    /** Infinity while the bar is unmeasured. */
    viewWidth: number;
    barRef: RefObject<HTMLElement | null>;
    menuRef: RefObject<HTMLDivElement | null>;
    /** Where focus goes when the last section, which held it, takes the row with it. */
    focusAfterCollapse: (() => void) | undefined;
    onRename: (sectionId: string) => void;
    onMenu: (sectionId: string, x: number, y: number) => void;
};

/** The bar as one tab stop: which section holds it, what a key on one does, and where focus goes. */
export const useSectionKeyboard = ({
    sections,
    pixelsPerBeat,
    scrollX,
    viewWidth,
    barRef,
    menuRef,
    focusAfterCollapse,
    onRename,
    onMenu,
}: SectionKeyboardInput) => {
    const [activeId, setActiveId] = useState<string | null>(null);
    const { registerButton, requestFocus } = useItemFocus();

    const view = { pixelsPerBeat, scrollX, viewWidth };
    const ordered = [...sections].sort((first, second) => first.startBeat - second.startBeat);
    const activeSection = ordered.find((section) => section.id === activeId);
    const firstInView = ordered.find((section) => isSectionInView(section, view));
    const tabStopId = (activeSection ?? firstInView ?? ordered[0])?.id;

    const focusSection = (section: ArrangementSection): void => {
        revealSection(section, view);
        setActiveId(section.id);
        requestFocus(section.id);
    };

    // After useItemFocus, so that a requested focus lands before a lost one is looked for.
    const { ownFocus, releaseFocus, releaseFocusOnBlur, setUnrecovered } = useItemFocusRecovery({
        orderedIds: ordered.map((section) => section.id),
        focusItem: (sectionId) => {
            const section = ordered.find((candidate) => candidate.id === sectionId);
            if (section) {
                focusSection(section);
            }
        },
        focusAfterLast: () => focusPastSections(focusAfterCollapse, barRef),
    });
    const { announcement, moveByBeat, deleteSection } = useSectionCommands({ sections, focusSection, setUnrecovered });

    const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, section: ArrangementSection): void => {
        handleHeaderItemKey(event, {
            focus: (to) => {
                const target = getFocusTarget(ordered, section.id, to);
                if (target) {
                    focusSection(target);
                }
            },
            move: (step) => {
                void moveByBeat(section, step);
            },
            rename: () => onRename(section.id),
            remove: () => {
                void deleteSection(section.id, true);
            },
            openMenu: (x, y) => onMenu(section.id, x, y),
        });
    };

    const holdFocus = (sectionId: string): void => {
        ownFocus(sectionId);
        setActiveId(sectionId);
    };

    return {
        tabStopId,
        releaseFocus,
        announcement,
        focusSection,
        deleteSection,
        handleKeyDown,
        holdFocus,
        handleFocus: (section: ArrangementSection): void => {
            holdFocus(section.id);
            revealSection(section, view);
        },
        handleBlur: (event: FocusEvent<HTMLElement>): void => {
            // The section's own menu keeps it as the owner.
            if (!menuRef.current?.contains(event.relatedTarget)) {
                releaseFocusOnBlur(event);
            }
        },
        registerButton,
        /** A press takes no focus, but Tab lands on the pressed section later. */
        pressSection: setActiveId,
    };
};
