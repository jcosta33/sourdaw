import { type MouseEvent, type ReactElement, useLayoutEffect, useRef, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { createMusicalPositionProjector, defaultTransportState } from '#/modules/Transport/useCases';
import { type LongPressPoint, useLongPress } from '#/utils/UI/useLongPress';

import { SECTION_COLORS } from '../../models/ColorPalette';
import { type ArrangementSection } from '../../models/Marker';
import { defaultMarkerStoreState, markerStore } from '../../stores/markerStore';

import { ARRANGEMENT_BAR_HEIGHT, getArrangementBarHeight } from './arrangementBarHeight';
import { describeMarkerPosition } from './markerFlagActions';
import { SectionBarItem } from './SectionBarItem';
import { SectionBarMenu, type SectionBarMenuState } from './SectionBarMenu';
import { renameSection } from './sectionActions';
import { TimelineChromeSurface } from './TimelineChromeSurface';
import { useSectionDrag } from './useSectionDrag';
import { useSectionKeyboard } from './useSectionKeyboard';

type ArrangementBarProps = {
    pixelsPerBeat: number;
    scrollX: number;
    /**
     * Given, the row shows only while the project has a section, and this takes the focus when the
     * last one, which held it, is gone. Left out, the row always shows.
     */
    focusAfterCollapse?: () => void;
};

const EMPTY_METER_MAP = { changes: [] };

export const ArrangementBar = ({ pixelsPerBeat, scrollX, focusAfterCollapse }: ArrangementBarProps): ReactElement => {
    const { sections } = useStore(markerStore, defaultMarkerStoreState);
    const transport = useStore(transportStore, defaultTransportState);
    const meterMap = useStore(timeSignatureMapStore, EMPTY_METER_MAP);
    const [menu, setMenu] = useState<SectionBarMenuState | null>(null);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [barElement, setBarElement] = useState<HTMLDivElement | null>(null);
    const [barWidth, setBarWidth] = useState(0);
    const menuRef = useRef<HTMLDivElement>(null);
    const drag = useSectionDrag(pixelsPerBeat, scrollX);
    const longPress = useLongPress();

    useLayoutEffect(() => {
        if (!barElement) {
            return undefined;
        }
        const observer = new ResizeObserver((entries) => {
            const entry = entries[0];
            if (entry) {
                setBarWidth(entry.contentRect.width);
            }
        });
        observer.observe(barElement);
        setBarWidth(barElement.getBoundingClientRect().width);
        return () => observer.disconnect();
    }, [barElement]);

    const hasSection = (sectionId: string): boolean => sections.some((section) => section.id === sectionId);

    // A section that has gone takes its menu and its name field with it, so an undo reopens neither.
    if (menu?.kind === 'section' && !hasSection(menu.sectionId)) {
        setMenu(null);
    }
    if (editingId !== null && !hasSection(editingId)) {
        setEditingId(null);
    }

    const openSectionMenu = (sectionId: string, x: number, y: number): void => {
        setMenu({ kind: 'section', x, y, sectionId });
    };

    const viewWidth = barWidth > 0 ? barWidth : Infinity;
    const keyboard = useSectionKeyboard({
        sections,
        pixelsPerBeat,
        scrollX,
        viewWidth,
        barElement,
        menuRef,
        focusAfterCollapse,
        onRename: setEditingId,
        onMenu: openSectionMenu,
    });

    const project = createMusicalPositionProjector({ transport, tempoMap: null, timeSignatureMap: meterMap });
    const rowHeight = focusAfterCollapse ? getArrangementBarHeight(sections.length) : ARRANGEMENT_BAR_HEIGHT;

    /** The menu for a point of the bar: that of the section under it, else the one that adds there. */
    const openMenuAt = (bar: Element, { clientX, clientY }: LongPressPoint): void => {
        const localX = clientX - bar.getBoundingClientRect().left;
        const hitSection = sections.find((section) => {
            const left = section.startBeat * pixelsPerBeat - scrollX;
            const width = (section.endBeat - section.startBeat) * pixelsPerBeat;
            return localX >= left && localX <= left + width;
        });

        if (hitSection) {
            openSectionMenu(hitSection.id, clientX, clientY);
        } else {
            setMenu({ kind: 'empty', x: clientX, y: clientY, beat: (localX + scrollX) / pixelsPerBeat });
        }
    };

    const handleContextMenu = (event: MouseEvent<HTMLDivElement>): void => {
        if (drag.isDragging()) {
            return;
        }
        event.preventDefault();
        // The long press that already opened the menu is not asked twice.
        if (longPress.hasFired()) {
            return;
        }
        longPress.settle();
        openMenuAt(event.currentTarget, event);
    };

    /** True for the mouse events a browser emulates after a long press, which must reach nothing. */
    const isAfterLongPress = (event: MouseEvent): boolean => {
        if (!longPress.hasFired()) {
            return false;
        }
        // Keeps focus in the menu, and the press from closing it as one outside.
        event.preventDefault();
        event.stopPropagation();
        return true;
    };

    const handleSectionMouseDown = (event: MouseEvent, section: ArrangementSection): void => {
        if (isAfterLongPress(event) || event.button !== 0 || editingId !== null) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        keyboard.pressSection(section.id);
        drag.start(event, section);
    };

    const finishRename = (section: ArrangementSection, name: string | null, returnFocus: boolean): void => {
        if (name !== null) {
            renameSection(section.id, name);
        }
        setEditingId(null);
        if (returnFocus) {
            keyboard.focusSection(section);
        }
    };

    const menuSectionIndex =
        menu?.kind === 'section' ? sections.findIndex((section) => section.id === menu.sectionId) : -1;

    return (
        <>
            {rowHeight > 0 ? (
                <TimelineChromeSurface
                    ref={setBarElement}
                    tone="slot"
                    // Clip, not hidden: focusing a section out of view must not scroll the bar.
                    className="select-none overflow-clip [-webkit-touch-callout:none]"
                    style={{ height: rowHeight }}
                    onContextMenu={handleContextMenu}
                    onMouseDown={isAfterLongPress}
                    onPointerDown={(event) => {
                        // A press on a section is the section's own.
                        if (event.target instanceof Element && event.target.closest('[data-section-id]')) {
                            return;
                        }
                        const bar = event.currentTarget;
                        longPress.start(event, (point) => openMenuAt(bar, point));
                    }}
                    role="region"
                    aria-label="Arrangement sections"
                >
                    {/* Names the row on hover; it stands under the sections, so they keep their own tooltips. */}
                    <div className="absolute inset-y-0 left-0 w-4" title="Sections" aria-hidden="true" />
                    {sections.map((section, index) => {
                        const preview = drag.preview?.sectionId === section.id ? drag.preview : null;
                        const startBeat = preview?.startBeat ?? section.startBeat;
                        const endBeat = preview?.endBeat ?? section.endBeat;
                        const left = startBeat * pixelsPerBeat - scrollX;
                        const width = (endBeat - startBeat) * pixelsPerBeat;

                        // Cull sections outside the bar. The tab stop, which is also the focused
                        // section, and the one being named stay mounted.
                        const isKept = section.id === keyboard.tabStopId || section.id === editingId;
                        if (!isKept && (left + width < 0 || left > viewWidth)) {
                            return null;
                        }

                        // The box ends with the view, so that the name's ellipsis is in sight; a section
                        // that ends in view leaves one pixel free to part it from the next.
                        const visibleLeft = Math.max(0, left);
                        const isEndInView = left + width <= viewWidth;
                        const drawnWidth = isEndInView
                            ? Math.max(0, left + width - visibleLeft - 1)
                            : Math.max(0, viewWidth - visibleLeft);

                        return (
                            <SectionBarItem
                                key={section.id}
                                section={section}
                                color={section.color || SECTION_COLORS[index % SECTION_COLORS.length]!}
                                left={visibleLeft}
                                width={drawnWidth}
                                isEndInView={isEndInView}
                                isDragged={preview !== null}
                                cursor={drag.getCursor(section.id)}
                                isNaming={editingId === section.id}
                                boxProps={{
                                    onPointerDown: (event) => {
                                        longPress.start(event, ({ clientX, clientY }) => {
                                            drag.cancel();
                                            openSectionMenu(section.id, clientX, clientY);
                                        });
                                    },
                                    onMouseDown: (event) => handleSectionMouseDown(event, section),
                                    onMouseMove: (event) => drag.hover(event, section),
                                    onMouseLeave: () => drag.leave(section),
                                    onDoubleClick: () => {
                                        if (!longPress.hasFired()) {
                                            setEditingId(section.id);
                                        }
                                    },
                                }}
                                buttonProps={{
                                    ref: keyboard.registerButton(section.id),
                                    tabIndex: section.id === keyboard.tabStopId ? 0 : -1,
                                    'aria-label': `${section.name}, ${describeMarkerPosition(section.startBeat, project)}`,
                                    onFocus: () => keyboard.handleFocus(section),
                                    onBlur: keyboard.handleBlur,
                                    onKeyDown: (event) => keyboard.handleKeyDown(event, section),
                                }}
                                onNameFocus={() => keyboard.holdFocus(section)}
                                onNameDone={(name, returnFocus) => finishRename(section, name, returnFocus)}
                            />
                        );
                    })}
                </TimelineChromeSurface>
            ) : null}
            <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                {keyboard.announcement}
            </p>
            {menu ? (
                <SectionBarMenu
                    menu={menu}
                    menuRef={menuRef}
                    sectionIndex={menuSectionIndex}
                    sectionCount={sections.length}
                    onClose={() => setMenu(null)}
                    onRename={setEditingId}
                    onDelete={(sectionId) => void keyboard.deleteSection(sectionId)}
                />
            ) : null}
        </>
    );
};
