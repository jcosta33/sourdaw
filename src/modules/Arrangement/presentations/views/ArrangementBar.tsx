import { type MouseEvent, type ReactElement, useLayoutEffect, useRef, useState } from 'react';

import { StatusAnnouncement } from '#/components/daw/StatusAnnouncement';
import { useStore } from '#/infra/store/useStore';
import { timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { createMusicalPositionProjector, defaultTransportState } from '#/modules/Transport/useCases';
import { isMacPlatform } from '#/utils/platformCapabilities';
import { keepFocusOnPress, releaseHeaderFocus } from '#/utils/UI/keepFocusOnPress';
import { type LongPressPoint, useLongPress } from '#/utils/UI/useLongPress';

import { SECTION_COLORS } from '../../models/ColorPalette';
import { type ArrangementSection } from '../../models/Marker';
import { defaultMarkerStoreState, markerStore } from '../../stores/markerStore';

import { ARRANGEMENT_BAR_HEIGHT, getArrangementBarHeight } from './arrangementBarHeight';
import { describeMarkerPosition } from './markerFlagActions';
import { SectionBarItem } from './SectionBarItem';
import { SectionBarMenu } from './SectionBarMenu';
import { getSectionBox } from './sectionBox';
import { renameSection } from './sectionActions';
import { TimelineChromeSurface } from './TimelineChromeSurface';
import { type NameEditEnding } from './useItemFocusRecovery';
import { useSectionDrag } from './useSectionDrag';
import { useSectionKeyboard } from './useSectionKeyboard';
import { useSectionMenuAndNaming } from './useSectionMenuAndNaming';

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

/** The colour the section at a place in the list is drawn in: its own, else the place's. */
const shownSectionColor = (sections: readonly ArrangementSection[], index: number): string | undefined =>
    sections[index]?.color || SECTION_COLORS[index % SECTION_COLORS.length];

/** The pressed section where the press names one, since boxes may overlap; else one spanning the point. */
const findMenuSectionId = (
    sections: readonly ArrangementSection[],
    pressed: EventTarget | null,
    beatSpan: { localX: number; pixelsPerBeat: number; scrollX: number }
): string | null => {
    const box = pressed instanceof Element ? pressed.closest('[data-section-id]') : null;
    if (box) {
        return box.getAttribute('data-section-id');
    }
    const { localX, pixelsPerBeat, scrollX } = beatSpan;
    const spanning = sections.find((section) => {
        const left = section.startBeat * pixelsPerBeat - scrollX;
        const width = (section.endBeat - section.startBeat) * pixelsPerBeat;
        return localX >= left && localX <= left + width;
    });
    return spanning?.id ?? null;
};

export const ArrangementBar = ({ pixelsPerBeat, scrollX, focusAfterCollapse }: ArrangementBarProps): ReactElement => {
    const { sections } = useStore(markerStore, defaultMarkerStoreState);
    const transport = useStore(transportStore, defaultTransportState);
    const meterMap = useStore(timeSignatureMapStore, EMPTY_METER_MAP);
    const { menu, setMenu, editing, editingId, setEditing } = useSectionMenuAndNaming(sections);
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

    const openSectionMenu = (sectionId: string, x: number, y: number, fromKeyboard = false): void => {
        // A long press sends no mouse down, and the menu must not come back to an item.
        if (!fromKeyboard) {
            releaseHeaderFocus();
        }
        // A menu already open moves to this section without a focus event.
        keyboard.holdFocus(sectionId);
        setMenu({ kind: 'section', x, y, sectionId, fromKeyboard });
    };
    const startRename = (sectionId: string, fromKeyboard: boolean): void => {
        setEditing({ sectionId, fromKeyboard });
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
        onRename: (sectionId) => startRename(sectionId, true),
        onMenu: (sectionId, x, y) => openSectionMenu(sectionId, x, y, true),
    });

    const project = createMusicalPositionProjector({ transport, tempoMap: null, timeSignatureMap: meterMap });
    const rowHeight = focusAfterCollapse ? getArrangementBarHeight(sections.length) : ARRANGEMENT_BAR_HEIGHT;

    /** The menu for a point of the bar: that of the section under it, else the one that adds there. */
    const openMenuAt = (bar: Element, { clientX, clientY }: LongPressPoint, pressed: EventTarget | null): void => {
        const localX = clientX - bar.getBoundingClientRect().left;
        const sectionId = findMenuSectionId(sections, pressed, { localX, pixelsPerBeat, scrollX });

        if (sectionId !== null) {
            openSectionMenu(sectionId, clientX, clientY);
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
        openMenuAt(event.currentTarget, event, event.target);
    };

    const handleSectionMouseDown = (event: MouseEvent, section: ArrangementSection): void => {
        if (longPress.swallowEmulatedPress(event)) {
            return;
        }
        keepFocusOnPress(event);
        keyboard.pressSection(section.id);
        // Ctrl+left on macOS is a secondary click: the context menu that follows is all it asks for.
        const isSecondary = event.button !== 0 || (event.ctrlKey && isMacPlatform());
        if (isSecondary || editingId !== null) {
            return;
        }
        event.stopPropagation();
        drag.start(event, section);
    };

    const finishRename = (section: ArrangementSection, name: string | null, ending: NameEditEnding): void => {
        if (name !== null) {
            renameSection(section.id, name);
        }
        setEditing(null);
        // Where only the window lost the focus, the section takes over from its field and stays the owner.
        if (ending === 'window-blur' || (ending === 'key' && editing?.fromKeyboard)) {
            keyboard.focusSection(section);
        } else {
            keyboard.releaseFocus();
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
                    onMouseDown={longPress.swallowEmulatedPress}
                    onPointerDown={(event) => {
                        const bar = event.currentTarget;
                        const target = event.target instanceof Element ? event.target : null;
                        // React bubbles a press out of the portalled menu here; that one and a press on
                        // a section are their own.
                        if (!target || !bar.contains(target) || target.closest('[data-section-id]')) {
                            return;
                        }
                        longPress.start(event, (point) => openMenuAt(bar, point, null));
                    }}
                    role="region"
                    aria-label="Arrangement sections"
                >
                    {/* Names the row on hover; it stands under the sections, so they keep their own tooltips. */}
                    <div className="absolute inset-y-0 left-0 w-4" title="Sections" aria-hidden="true" />
                    {sections.map((section, index) => {
                        const preview = drag.preview?.sectionId === section.id ? drag.preview : null;

                        // Cull sections outside the bar. The tab stop, which is also the focused
                        // section, and the one being named stay mounted.
                        const isKept = section.id === keyboard.tabStopId || section.id === editingId;
                        const box = getSectionBox(preview ?? section, { pixelsPerBeat, scrollX, viewWidth }, isKept);
                        if (!box) {
                            return null;
                        }

                        return (
                            <SectionBarItem
                                key={section.id}
                                section={section}
                                color={shownSectionColor(sections, index)!}
                                {...box}
                                viewWidth={viewWidth}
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
                                            startRename(section.id, false);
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
                                onNameFocus={() => keyboard.holdFocus(section.id)}
                                onNameDone={(name, ending) => finishRename(section, name, ending)}
                            />
                        );
                    })}
                </TimelineChromeSurface>
            ) : null}
            <StatusAnnouncement announcement={keyboard.announcement} />
            {menu ? (
                <SectionBarMenu
                    menu={menu}
                    menuRef={menuRef}
                    sectionIndex={menuSectionIndex}
                    sectionCount={sections.length}
                    shownColor={shownSectionColor(sections, menuSectionIndex)}
                    onClose={() => {
                        // A menu a key opened hands the focus back to its section, which a window without
                        // the focus tells of only once it has it again. So the section stays the owner
                        // until its own blur.
                        const handsFocusBack = menu.kind === 'section' && menu.fromKeyboard;
                        if (!handsFocusBack) {
                            keyboard.releaseFocus();
                        }
                        setMenu(null);
                    }}
                    onRename={startRename}
                    onDelete={(sectionId, fromKeyboard) => void keyboard.deleteSection(sectionId, fromKeyboard)}
                />
            ) : null}
        </>
    );
};
