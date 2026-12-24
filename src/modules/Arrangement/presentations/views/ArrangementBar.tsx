import { type ReactElement, type MouseEvent, useState, useRef, useEffect, useLayoutEffect } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawSwatchButton } from '#/components/daw/DawSwatchButton';
import { Row } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { signalColorStyle } from '#/utils/UI/signalTintStyle';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { SECTION_COLORS } from '../../models/ColorPalette';
import { type ArrangementSection } from '../../models/Marker';
import { markerStore, type MarkerStoreState } from '../../stores/markerStore';

import { addSectionAt } from './addSectionAt';
import { TimelineChromeSurface } from './TimelineChromeSurface';

type ArrangementBarProps = {
    pixelsPerBeat: number;
    scrollX: number;
};

type ContextMenuState =
    | { kind: 'none' }
    | { kind: 'empty'; x: number; y: number; beat: number }
    | { kind: 'section'; x: number; y: number; section: ArrangementSection };

type EditingState = { sectionId: string; name: string } | null;

type DragMode = 'move' | 'resize-left' | 'resize-right';

type DragState = {
    sectionId: string;
    mode: DragMode;
    startClientX: number;
    originalStart: number;
    originalEnd: number;
} | null;

/** 18px of sections below the 3px of empty slot at the header's top. */
export const ARRANGEMENT_BAR_HEIGHT = 21;
const EDGE_ZONE = 6; // px from edge to detect resize handle

const defaultMarkerState: MarkerStoreState = { markers: [], sections: [] };

/** A square box whose tint, text and top line are all mixed from the section's colour. */
const SECTION_CLASS =
    'absolute bottom-0 top-[3px] items-start overflow-hidden text-[color:color-mix(in_oklab,var(--signal)_30%,var(--color-timeline-section-ink))] bg-[linear-gradient(180deg,color-mix(in_oklab,var(--signal)_26%,var(--color-timeline-section-base)),var(--color-timeline-section-base))] shadow-[inset_0_1.5px_color-mix(in_oklab,var(--signal)_var(--timeline-section-line-mix),var(--color-timeline-section-line))]';

export const ArrangementBar = ({ pixelsPerBeat, scrollX }: ArrangementBarProps): ReactElement => {
    const markerState = useStore(markerStore, defaultMarkerState);

    const sections = markerState.sections;
    const [contextMenu, setContextMenu] = useState<ContextMenuState>({ kind: 'none' });
    const [editing, setEditing] = useState<EditingState>(null);
    const [dragPreview, setDragPreview] = useState<{
        sectionId: string;
        startBeat: number;
        endBeat: number;
    } | null>(null);
    const [hoverEdge, setHoverEdge] = useState<{
        sectionId: string;
        edge: 'left' | 'right';
    } | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const dragRef = useRef<DragState>(null);
    const barRef = useRef<HTMLDivElement>(null);
    // Holds the teardown for the in-flight drag's global listeners so an unmount
    // mid-drag can detach them; null when no drag is active.
    const dragCleanupRef = useRef<(() => void) | null>(null);
    const [barWidth, setBarWidth] = useState(0);

    const editingSectionId = editing?.sectionId;
    useEffect(() => {
        if (editingSectionId !== undefined && inputRef.current) {
            inputRef.current.focus();
            inputRef.current.select();
        }
    }, [editingSectionId]);

    // Detach any global drag listeners still attached when the bar unmounts.
    useEffect(() => {
        return () => {
            dragCleanupRef.current?.();
            dragCleanupRef.current = null;
        };
    }, []);

    useLayoutEffect(() => {
        const bar = barRef.current;
        if (!bar) {
            return undefined;
        }
        const observer = new ResizeObserver((entries) => {
            const entry = entries[0];
            if (entry) {
                setBarWidth(entry.contentRect.width);
            }
        });
        observer.observe(bar);
        setBarWidth(bar.getBoundingClientRect().width);
        return () => observer.disconnect();
    }, []);

    useContextMenuDismiss(menuRef, () => setContextMenu({ kind: 'none' }));

    const detectEdge = (event: MouseEvent, section: ArrangementSection): 'left' | 'right' | null => {
        const parentRect = (event.currentTarget.parentElement ?? event.currentTarget).getBoundingClientRect();
        const localX = event.clientX - parentRect.left;
        const sectionLeftPx = section.startBeat * pixelsPerBeat - scrollX;
        const sectionRightPx = section.endBeat * pixelsPerBeat - scrollX;

        if (Math.abs(localX - sectionLeftPx) <= EDGE_ZONE) {
            return 'left';
        }
        if (Math.abs(localX - sectionRightPx) <= EDGE_ZONE) {
            return 'right';
        }
        return null;
    };

    const handleSectionMouseDown = (event: MouseEvent, section: ArrangementSection) => {
        if (event.button !== 0 || editing) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();

        // Detect which part was clicked: edge (resize) or body (move)
        const edge = detectEdge(event, section);
        const mode: DragMode = (() => {
            if (edge === 'left') {
                return 'resize-left';
            }
            if (edge === 'right') {
                return 'resize-right';
            }
            return 'move';
        })();

        const startX = event.clientX;
        const origStart = section.startBeat;
        const origEnd = section.endBeat;
        let lastStart = origStart;
        let lastEnd = origEnd;

        dragRef.current = {
            sectionId: section.id,
            mode,
            startClientX: startX,
            originalStart: origStart,
            originalEnd: origEnd,
        };

        const handleMouseMove = (moveEvent: globalThis.MouseEvent) => {
            const deltaPx = moveEvent.clientX - startX;
            const deltaBeats = deltaPx / pixelsPerBeat;

            if (mode === 'move') {
                const newStart = Math.max(0, Math.round(origStart + deltaBeats));
                const duration = origEnd - origStart;
                lastStart = newStart;
                lastEnd = newStart + duration;
            } else if (mode === 'resize-left') {
                lastStart = Math.max(0, Math.round(origStart + deltaBeats));
                lastEnd = origEnd;
                // Enforce minimum duration
                if (lastEnd - lastStart < 4) {
                    lastStart = lastEnd - 4;
                }
            } else {
                lastStart = origStart;
                lastEnd = Math.max(origStart + 4, Math.round(origEnd + deltaBeats));
            }

            setDragPreview({ sectionId: section.id, startBeat: lastStart, endBeat: lastEnd });
        };

        const detachListeners = () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };

        const handleMouseUp = () => {
            if (mode === 'move' && lastStart !== origStart) {
                void executeUserAppAction({
                    type: 'moveSection',
                    payload: { sectionId: section.id, startBeat: lastStart },
                });
            } else if (
                (mode === 'resize-left' || mode === 'resize-right') &&
                (lastStart !== origStart || lastEnd !== origEnd)
            ) {
                void executeUserAppAction({
                    type: 'resizeSection',
                    payload: { sectionId: section.id, startBeat: lastStart, endBeat: lastEnd },
                });
            }
            dragRef.current = null;
            setDragPreview(null);
            detachListeners();
            dragCleanupRef.current = null;
        };

        dragCleanupRef.current = detachListeners;
        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
    };

    const handleSectionMouseMove = (event: MouseEvent, section: ArrangementSection) => {
        if (dragRef.current) {
            return;
        }
        const edge = detectEdge(event, section);
        if (edge) {
            setHoverEdge({ sectionId: section.id, edge });
        } else if (hoverEdge?.sectionId === section.id) {
            setHoverEdge(null);
        }
    };

    const handleSectionMouseLeave = (section: ArrangementSection) => {
        if (hoverEdge?.sectionId === section.id && !dragRef.current) {
            setHoverEdge(null);
        }
    };

    const handleBarContextMenu = (event: MouseEvent<HTMLDivElement>) => {
        if (dragRef.current) {
            return;
        }
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        const localX = event.clientX - rect.left;
        const beat = (localX + scrollX) / pixelsPerBeat;

        const hitSection = sections.find((state) => {
            const sx = state.startBeat * pixelsPerBeat - scrollX;
            const sw = (state.endBeat - state.startBeat) * pixelsPerBeat;
            return localX >= sx && localX <= sx + sw;
        });

        if (hitSection) {
            setContextMenu({ kind: 'section', x: event.clientX, y: event.clientY, section: hitSection });
        } else {
            setContextMenu({ kind: 'empty', x: event.clientX, y: event.clientY, beat });
        }
    };

    const handleAddSection = () => {
        if (contextMenu.kind !== 'empty') {
            return;
        }
        addSectionAt(contextMenu.beat);
        setContextMenu({ kind: 'none' });
    };

    const handleDeleteSection = () => {
        if (contextMenu.kind !== 'section') {
            return;
        }
        void executeUserAppAction({ type: 'removeSection', payload: { sectionId: contextMenu.section.id } });
        setContextMenu({ kind: 'none' });
    };

    const handleRehearseSection = (loop: boolean) => {
        if (contextMenu.kind !== 'section') {
            return;
        }
        void executeUserAppAction({
            type: 'rehearseSection',
            payload: { sectionId: contextMenu.section.id, loop },
        });
        setContextMenu({ kind: 'none' });
    };

    const handleStartRename = () => {
        if (contextMenu.kind !== 'section') {
            return;
        }
        setEditing({ sectionId: contextMenu.section.id, name: contextMenu.section.name });
        setContextMenu({ kind: 'none' });
    };

    const commitRename = () => {
        if (!editing) {
            return;
        }
        const trimmed = editing.name.trim();
        if (trimmed) {
            void executeUserAppAction({
                type: 'renameSection',
                payload: { sectionId: editing.sectionId, name: trimmed },
            });
        }
        setEditing(null);
    };

    const getSectionColor = (section: ArrangementSection, index: number): string => {
        if (section.color) {
            return section.color;
        }
        return SECTION_COLORS[index % SECTION_COLORS.length]!;
    };

    const getCursorForSection = (section: ArrangementSection): string => {
        if (dragRef.current?.sectionId === section.id) {
            const mode = dragRef.current.mode;
            return mode === 'move' ? 'grabbing' : 'col-resize';
        }
        if (hoverEdge?.sectionId === section.id) {
            return 'col-resize';
        }
        return 'grab';
    };

    return (
        <TimelineChromeSurface
            ref={barRef}
            tone="slot"
            className="select-none"
            style={{ height: ARRANGEMENT_BAR_HEIGHT }}
            onContextMenu={handleBarContextMenu}
            role="region"
            aria-label="Arrangement sections"
        >
            {/* Names the row on hover; it stands under the sections, so they keep their own tooltips. */}
            <div className="absolute inset-y-0 left-0 w-4" title="Sections" aria-hidden="true" />
            {sections.map((section, index) => {
                const isDragging = dragPreview?.sectionId === section.id;
                const displayStart = isDragging ? dragPreview.startBeat : section.startBeat;
                const displayEnd = isDragging ? dragPreview.endBeat : section.endBeat;
                const left = displayStart * pixelsPerBeat - scrollX;
                const width = (displayEnd - displayStart) * pixelsPerBeat;

                // Cull sections outside the bar's actual width; fall back to a
                // permissive bound until the bar has been measured.
                const rightBound = barWidth > 0 ? barWidth : Infinity;
                if (left + width < 0 || left > rightBound) {
                    return null;
                }

                const color = getSectionColor(section, index);
                const isEditing = editing?.sectionId === section.id;
                // The box ends with the view, so that the name's ellipsis is in sight; a section that
                // ends in view leaves one pixel free to part it from the next.
                const visibleLeft = Math.max(0, left);
                const isEndInView = left + width <= rightBound;
                const drawnWidth = isEndInView
                    ? Math.max(0, left + width - visibleLeft - 1)
                    : Math.max(0, rightBound - visibleLeft);

                return (
                    <Row
                        key={section.id}
                        role="group"
                        aria-label={section.name}
                        className={SECTION_CLASS}
                        style={{
                            ...signalColorStyle(color),
                            left: visibleLeft,
                            width: drawnWidth,
                            cursor: getCursorForSection(section),
                            opacity: isDragging ? 0.7 : 1,
                            transition: isDragging ? 'none' : undefined,
                        }}
                        title={section.name}
                        onMouseDown={(event) => handleSectionMouseDown(event, section)}
                        onMouseMove={(event) => handleSectionMouseMove(event, section)}
                        onMouseLeave={() => handleSectionMouseLeave(section)}
                        onDoubleClick={() => {
                            if (!isEditing) {
                                setEditing({ sectionId: section.id, name: section.name });
                            }
                        }}
                    >
                        {/* Left resize handle visual */}
                        <div
                            className="absolute left-0 top-0 bottom-0 w-[3px] hover:bg-text-primary/20 transition-colors"
                            style={{ cursor: 'col-resize' }}
                        />
                        {isEditing ? (
                            <DawCompactInput
                                ref={inputRef}
                                size="micro"
                                className="h-full w-full border-0 bg-transparent px-1.5 text-[11px] font-medium text-current shadow-none focus-visible:ring-0"
                                value={editing.name}
                                onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                                onBlur={commitRename}
                                onMouseDown={(event) => event.stopPropagation()}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter') {
                                        commitRename();
                                    }
                                    if (event.key === 'Escape') {
                                        setEditing(null);
                                    }
                                }}
                            />
                        ) : (
                            <span className="min-w-0 truncate px-[7px] pt-px text-[11px] font-medium leading-[17px]">
                                {section.name}
                            </span>
                        )}
                        {/* Right resize handle visual */}
                        {isEndInView ? (
                            <div
                                className="absolute right-0 top-0 bottom-0 w-[3px] hover:bg-text-primary/20 transition-colors"
                                style={{ cursor: 'col-resize' }}
                            />
                        ) : null}
                    </Row>
                );
            })}
            {sections.length === 0 ? (
                <Row justify="center" className="h-full">
                    <DawInlineHint className="py-0 text-[11px] leading-4 text-text-tertiary">
                        Right-click to add arrangement sections
                    </DawInlineHint>
                </Row>
            ) : null}
            {contextMenu.kind !== 'none' ? (
                <DawContextMenuSurface
                    ref={menuRef}
                    x={contextMenu.x}
                    y={contextMenu.y}
                    xClampOffset={140}
                    yClampOffset={contextMenu.kind === 'empty' ? 40 : 240}
                    onClose={() => setContextMenu({ kind: 'none' })}
                    onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                    }}
                    className="min-w-[140px] p-1"
                    role="menu"
                >
                    {contextMenu.kind === 'empty' ? (
                        <DawMenuButton onClick={handleAddSection}>Add Section</DawMenuButton>
                    ) : null}
                    {contextMenu.kind === 'section' ? (
                        <>
                            <DawMenuButton onClick={() => handleRehearseSection(false)}>Play Section</DawMenuButton>
                            <DawMenuButton onClick={() => handleRehearseSection(true)}>Loop Section</DawMenuButton>
                            <DawMenuSeparator className="mx-1 my-0.5 border-border/50" />
                            <DawMenuButton onClick={handleStartRename}>Rename</DawMenuButton>
                            <DawMenuMutedRow className="px-2">Color</DawMenuMutedRow>
                            <Row align="stretch" gap={1} className="px-2 pb-1">
                                {SECTION_COLORS.map((context) => (
                                    <DawSwatchButton
                                        key={context}
                                        color={context}
                                        onClick={() => {
                                            void executeUserAppAction({
                                                type: 'setSectionColor',
                                                payload: { sectionId: contextMenu.section.id, color: context },
                                            });
                                            setContextMenu({ kind: 'none' });
                                        }}
                                        aria-label={`Set color ${context}`}
                                    />
                                ))}
                            </Row>
                            <DawMenuSeparator className="mx-1 my-0.5 border-border/50" />
                            <DawMenuButton
                                disabled={sections.indexOf(contextMenu.section) === 0}
                                onClick={() => {
                                    void executeUserAppAction({
                                        type: 'reorderSection',
                                        payload: { sectionId: contextMenu.section.id, direction: 'left' },
                                    });
                                    setContextMenu({ kind: 'none' });
                                }}
                            >
                                Move Left
                            </DawMenuButton>
                            <DawMenuButton
                                disabled={sections.indexOf(contextMenu.section) === sections.length - 1}
                                onClick={() => {
                                    void executeUserAppAction({
                                        type: 'reorderSection',
                                        payload: { sectionId: contextMenu.section.id, direction: 'right' },
                                    });
                                    setContextMenu({ kind: 'none' });
                                }}
                            >
                                Move Right
                            </DawMenuButton>
                            <DawMenuSeparator className="mx-1 my-0.5 border-border/50" />
                            <DawMenuButton tone="danger" onClick={handleDeleteSection}>
                                Delete
                            </DawMenuButton>
                        </>
                    ) : null}
                </DawContextMenuSurface>
            ) : null}
        </TimelineChromeSurface>
    );
};
