import { type FocusEvent, type KeyboardEvent, type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { createMusicalPositionProjector } from '#/modules/Transport/useCases';
import { focusWithoutTabStop } from '#/utils/UI/focusWithoutTabStop';

import { type ArrangementSection } from '../../models/Marker';
import { setScrollX } from '../../stores/timelineViewStore';

import { describeMarkerPosition } from './markerFlagActions';
import { getMarkerFlagKeyIntent } from './markerFlagKeyboard';
import { moveSectionTo, readSectionStart, removeSectionById } from './sectionActions';

/** Room left beside a section scrolled into view. */
const REVEAL_MARGIN_PX = 24;

type SectionKeyboardInput = {
    sections: readonly ArrangementSection[];
    pixelsPerBeat: number;
    scrollX: number;
    /** Infinity while the bar is unmeasured. */
    viewWidth: number;
    barElement: HTMLElement | null;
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
    barElement,
    menuRef,
    focusAfterCollapse,
    onRename,
    onMenu,
}: SectionKeyboardInput) => {
    const [activeId, setActiveId] = useState<string | null>(null);
    const [announcement, setAnnouncement] = useState('');
    const [focusRequest, setFocusRequest] = useState<{ sectionId: string } | null>(null);
    const handledFocusRef = useRef<{ sectionId: string } | null>(null);
    const buttonsRef = useRef(new Map<string, HTMLButtonElement>());
    /** The section whose button, menu or name field has focus. */
    const focusOwnerRef = useRef<string | null>(null);
    /** The same, for the render, which keeps that section mounted. */
    const [focusedId, setFocusedId] = useState<string | null>(null);
    /** A section being deleted by pointer, whose focus moves to no neighbour. */
    const unrecoveredRef = useRef<string | null>(null);
    /** The order at the last render, to find the neighbour of a section that has since gone. */
    const lastOrderRef = useRef<string[]>([]);
    /** The beat each section is headed for, and how many keyboard moves have yet to settle. */
    const pendingMovesRef = useRef(new Map<string, { beat: number; count: number }>());

    const ordered = [...sections].sort((first, second) => first.startBeat - second.startBeat);
    const isInView = (section: ArrangementSection): boolean =>
        section.endBeat * pixelsPerBeat > scrollX && section.startBeat * pixelsPerBeat - scrollX < viewWidth;
    const activeSection = ordered.find((section) => section.id === activeId);
    const tabStopId = (activeSection ?? ordered.find(isInView) ?? ordered[0])?.id;

    const reveal = (section: ArrangementSection): void => {
        if (isInView(section)) {
            return;
        }
        const startX = section.startBeat * pixelsPerBeat;
        if (startX < scrollX) {
            setScrollX(startX - REVEAL_MARGIN_PX);
            return;
        }
        const endInViewScroll = section.endBeat * pixelsPerBeat + REVEAL_MARGIN_PX - viewWidth;
        setScrollX(Math.min(startX - REVEAL_MARGIN_PX, endInViewScroll));
    };

    const focusSection = (section: ArrangementSection): void => {
        reveal(section);
        setActiveId(section.id);
        setFocusRequest({ sectionId: section.id });
    };

    // A requested section may only be mounted by the render the request causes.
    useLayoutEffect(() => {
        if (!focusRequest || handledFocusRef.current === focusRequest) {
            return;
        }
        const button = buttonsRef.current.get(focusRequest.sectionId);
        if (button) {
            handledFocusRef.current = focusRequest;
            button.focus({ preventScroll: true });
        }
    });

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

    const moveByBeat = async (section: ArrangementSection, step: -1 | 1): Promise<void> => {
        // Counted from where the moves still pending will leave it, else from where it stands now.
        const pending = pendingMovesRef.current.get(section.id);
        const from = pending?.beat ?? readSectionStart(section.id);
        if (from === null) {
            return;
        }
        const beat = Math.max(0, from + step);
        if (beat === from) {
            return;
        }
        pendingMovesRef.current.set(section.id, { beat, count: (pending?.count ?? 0) + 1 });

        const moved = await moveSectionTo(section.id, beat);

        const stillPending = pendingMovesRef.current.get(section.id);
        if (stillPending) {
            stillPending.count -= 1;
            if (stillPending.count === 0) {
                pendingMovesRef.current.delete(section.id);
            }
        }
        if (!moved) {
            return;
        }
        focusSection({ ...section, startBeat: beat, endBeat: beat + (section.endBeat - section.startBeat) });
        const position = describeMarkerPosition(beat, createMusicalPositionProjector());
        setAnnouncement(`${section.name} moved to ${position}`);
    };

    const deleteSection = async (sectionId: string, fromKeyboard: boolean): Promise<void> => {
        const section = sections.find((candidate) => candidate.id === sectionId);
        if (!section) {
            return;
        }
        unrecoveredRef.current = fromKeyboard ? null : sectionId;
        const isRemoved = await removeSectionById(sectionId);
        unrecoveredRef.current = null;
        if (isRemoved) {
            setAnnouncement(`${section.name} deleted`);
        }
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, section: ArrangementSection): void => {
        const intent = getMarkerFlagKeyIntent(event);
        if (!intent) {
            return;
        }
        // Claims the key, so Enter does not also stop the transport nor Delete remove the selected clips.
        event.preventDefault();

        if (intent.type === 'focus') {
            const index = ordered.findIndex((candidate) => candidate.id === section.id);
            const targets = {
                previous: ordered[index - 1],
                next: ordered[index + 1],
                first: ordered[0],
                last: ordered.at(-1),
            };
            const target = targets[intent.to];
            if (target) {
                focusSection(target);
            }
            return;
        }
        if (intent.type === 'move') {
            void moveByBeat(section, intent.step);
            return;
        }
        if (intent.type === 'rename') {
            onRename(section.id);
            return;
        }
        if (intent.type === 'delete') {
            // A held key must not work through the whole row of sections.
            if (!event.repeat) {
                void deleteSection(section.id, true);
            }
            return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        onMenu(section.id, rect.left, rect.bottom);
    };

    const holdFocus = (section: ArrangementSection): void => {
        focusOwnerRef.current = section.id;
        setFocusedId(section.id);
        setActiveId(section.id);
    };
    const releaseFocus = (): void => {
        focusOwnerRef.current = null;
        setFocusedId(null);
    };

    return {
        tabStopId,
        focusedId,
        releaseFocus,
        announcement,
        focusSection,
        deleteSection,
        handleKeyDown,
        holdFocus,
        handleFocus: (section: ArrangementSection): void => {
            holdFocus(section);
            reveal(section);
        },
        handleBlur: (event: FocusEvent<HTMLElement>): void => {
            // The section's own menu keeps it as the owner.
            if (!menuRef.current?.contains(event.relatedTarget)) {
                releaseFocus();
            }
        },
        registerButton:
            (sectionId: string) =>
            (button: HTMLButtonElement | null): (() => void) | undefined => {
                if (!button) {
                    return undefined;
                }
                buttonsRef.current.set(sectionId, button);
                return () => {
                    buttonsRef.current.delete(sectionId);
                };
            },
        /** A press takes no focus, but Tab lands on the pressed section later. */
        pressSection: setActiveId,
    };
};
