import { type ReactElement, type MouseEvent, useState, useRef, useEffect, useLayoutEffect } from 'react';

import { Flag } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawSwatchButton } from '#/components/daw/DawSwatchButton';
import { SIGNAL_TINT_CLASS, signalColorStyle } from '#/components/daw/signalTintStyle';
import { Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { MARKER_COLOR_PRESETS as MARKER_COLORS } from '../../models/ColorPalette';
import { type Marker } from '../../models/Marker';
import { markerStore, type MarkerStoreState } from '../../stores/markerStore';

import { TimelineChromeSurface } from './TimelineChromeSurface';

type MarkerLaneProps = {
    pixelsPerBeat: number;
    scrollX: number;
};

type ContextMenuState =
    | { kind: 'none' }
    | { kind: 'empty'; x: number; y: number; beat: number }
    | { kind: 'marker'; x: number; y: number; marker: Marker };

type EditingState = { markerId: string; name: string } | null;

type DragState = {
    markerId: string;
    startClientX: number;
    originalBeat: number;
} | null;

export const MARKER_LANE_HEIGHT = 20;
/** Clear space between a marker's label and the next marker's line. */
const MARKER_LABEL_CLEARANCE = 4;
/** Line, gap, padding, flag, gap, one letter with an ellipsis, padding: less than this shows the flag alone. */
const MIN_NAMED_MARKER_WIDTH = 50;
const MARKER_LINE_WIDTH = 2;

const defaultMarkerState: MarkerStoreState = { markers: [], sections: [] };

/**
 * The room a marker's label has before the next marker's line, which never takes this marker's own,
 * and whether its name is shown there. A label being edited is not held back.
 */
function fitMarkerLabel(
    orderedBeats: readonly number[],
    beat: number,
    { pixelsPerBeat, scrollX }: { pixelsPerBeat: number; scrollX: number },
    isEditing: boolean
): { room: number | undefined; showsName: boolean } {
    const nextBeat = orderedBeats.find((candidate) => candidate > beat);
    if (nextBeat === undefined || isEditing) {
        return { room: undefined, showsName: true };
    }
    const left = beat * pixelsPerBeat - scrollX;
    const nextLeft = Math.max(0, nextBeat * pixelsPerBeat - scrollX);
    const room = Math.max(MARKER_LINE_WIDTH, nextLeft - Math.max(0, left) - MARKER_LABEL_CLEARANCE);
    return { room, showsName: room >= MIN_NAMED_MARKER_WIDTH };
}

export const MarkerLane = ({ pixelsPerBeat, scrollX }: MarkerLaneProps): ReactElement => {
    const markerState = useStore(markerStore, defaultMarkerState);

    const markers = markerState.markers;
    const [contextMenu, setContextMenu] = useState<ContextMenuState>({ kind: 'none' });
    const [editing, setEditing] = useState<EditingState>(null);
    const [dragPreview, setDragPreview] = useState<{ markerId: string; beat: number } | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const dragRef = useRef<DragState>(null);
    const laneRef = useRef<HTMLDivElement>(null);
    // Holds the teardown for the in-flight drag's global listeners so an unmount
    // mid-drag can detach them; null when no drag is active.
    const dragCleanupRef = useRef<(() => void) | null>(null);
    const [laneWidth, setLaneWidth] = useState(0);

    const editingMarkerId = editing?.markerId;
    useEffect(() => {
        if (editingMarkerId !== undefined && inputRef.current) {
            inputRef.current.focus();
            inputRef.current.select();
        }
    }, [editingMarkerId]);

    // Detach any global drag listeners still attached when the lane unmounts.
    useEffect(() => {
        return () => {
            dragCleanupRef.current?.();
            dragCleanupRef.current = null;
        };
    }, []);

    useLayoutEffect(() => {
        const lane = laneRef.current;
        if (!lane) {
            return undefined;
        }
        const observer = new ResizeObserver((entries) => {
            const entry = entries[0];
            if (entry) {
                setLaneWidth(entry.contentRect.width);
            }
        });
        observer.observe(lane);
        setLaneWidth(lane.getBoundingClientRect().width);
        return () => observer.disconnect();
    }, []);

    useContextMenuDismiss(menuRef, () => setContextMenu({ kind: 'none' }));

    // Compute final beat on mouseup by reading the last mousemove position
    // We use a ref-based approach for the final commit to avoid stale closure
    const handleMarkerDragStartStable = (event: MouseEvent, marker: Marker) => {
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();

        const startX = event.clientX;
        const originalBeat = marker.beat;
        let lastBeat = originalBeat;

        dragRef.current = {
            markerId: marker.id,
            startClientX: startX,
            originalBeat,
        };

        const handleMouseMove = (moveEvent: globalThis.MouseEvent) => {
            const deltaPx = moveEvent.clientX - startX;
            const deltaBeats = deltaPx / pixelsPerBeat;
            lastBeat = Math.max(0, Math.round(originalBeat + deltaBeats));
            setDragPreview({ markerId: marker.id, beat: lastBeat });
        };

        const detachListeners = () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };

        const handleMouseUp = () => {
            if (lastBeat !== originalBeat) {
                void executeUserAppAction({ type: 'moveMarker', payload: { markerId: marker.id, beat: lastBeat } });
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

    const handleLaneContextMenu = (event: MouseEvent<HTMLDivElement>) => {
        if (dragRef.current) {
            return;
        }
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        const localX = event.clientX - rect.left;
        const clickBeat = (localX + scrollX) / pixelsPerBeat;

        // Find if clicked near an existing marker (within ~10 pixels)
        const hitMarker = markers.find((message) => {
            const mx = message.beat * pixelsPerBeat - scrollX;
            return Math.abs(localX - mx) < 10;
        });

        if (hitMarker) {
            setContextMenu({ kind: 'marker', x: event.clientX, y: event.clientY, marker: hitMarker });
        } else {
            setContextMenu({ kind: 'empty', x: event.clientX, y: event.clientY, beat: clickBeat });
        }
    };

    const handleAddMarker = () => {
        if (contextMenu.kind !== 'empty') {
            return;
        }

        const beat = Math.floor(contextMenu.beat); // Snap to beat
        void executeUserAppAction({ type: 'addMarker', payload: { beat, name: 'New Marker' } });
        setContextMenu({ kind: 'none' });
    };

    const handleDeleteMarker = () => {
        if (contextMenu.kind !== 'marker') {
            return;
        }
        void executeUserAppAction({ type: 'removeMarker', payload: { markerId: contextMenu.marker.id } });
        setContextMenu({ kind: 'none' });
    };

    const handleStartRename = () => {
        if (contextMenu.kind !== 'marker') {
            return;
        }
        setEditing({ markerId: contextMenu.marker.id, name: contextMenu.marker.name });
        setContextMenu({ kind: 'none' });
    };

    const commitRename = () => {
        if (!editing) {
            return;
        }
        const trimmed = editing.name.trim();
        if (trimmed) {
            void executeUserAppAction({ type: 'renameMarker', payload: { markerId: editing.markerId, name: trimmed } });
        }
        setEditing(null);
    };

    const shownBeat = (marker: Marker): number =>
        dragPreview?.markerId === marker.id ? dragPreview.beat : marker.beat;
    const orderedBeats = markers.map(shownBeat).toSorted((first, second) => first - second);

    return (
        <TimelineChromeSurface
            ref={laneRef}
            className="select-none"
            style={{
                height: MARKER_LANE_HEIGHT,
            }}
            onContextMenu={handleLaneContextMenu}
            role="region"
            aria-label="Timeline markers"
        >
            {markers.map((marker) => {
                const isDragging = dragPreview?.markerId === marker.id;
                const displayBeat = shownBeat(marker);
                const left = displayBeat * pixelsPerBeat - scrollX;
                // Cull markers outside the lane's actual width; fall back to a
                // permissive bound until the lane has been measured.
                const rightBound = laneWidth > 0 ? laneWidth + 50 : Infinity;
                if (left < -50 || left > rightBound) {
                    return null;
                }

                const isEditing = editing?.markerId === marker.id;
                const view = { pixelsPerBeat, scrollX };
                const { room, showsName } = fitMarkerLabel(orderedBeats, displayBeat, view, isEditing);

                return (
                    <Row
                        gap={1}
                        // The name field keeps its full width over the markers after it.
                        className={cn('absolute top-0 bottom-0 group', isEditing && 'z-10')}
                        key={marker.id}
                        style={{
                            ...signalColorStyle(marker.color),
                            left: Math.max(0, left),
                            maxWidth: room,
                            opacity: isDragging ? 0.7 : 1,
                            transition: isDragging ? 'none' : 'left 0.1s ease-out',
                        }}
                        title={marker.name}
                        onDoubleClick={() => {
                            if (!isEditing) {
                                setEditing({ markerId: marker.id, name: marker.name });
                            }
                        }}
                    >
                        <Stack
                            className="h-full w-[2px] shrink-0 cursor-ew-resize bg-[var(--signal)] hover:w-[4px] hover:-ml-[1px] transition-all"
                            onMouseDown={(event) => handleMarkerDragStartStable(event, marker)}
                        >
                            {null}
                        </Stack>
                        <Row
                            gap={1}
                            className={cn(
                                'min-w-0 overflow-hidden rounded-micro px-1.5 py-0.5 cursor-grab active:cursor-grabbing hover:brightness-110',
                                SIGNAL_TINT_CLASS
                            )}
                            onMouseDown={(event) => handleMarkerDragStartStable(event, marker)}
                        >
                            <Flag className="size-2.5 shrink-0" />
                            {isEditing ? (
                                <DawCompactInput
                                    ref={inputRef}
                                    size="micro"
                                    className="h-3.5 min-w-[60px] border-0 bg-transparent px-0 py-0 text-[11px] leading-[14px] font-medium text-current shadow-none focus-visible:ring-0"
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
                            ) : null}
                            {!isEditing ? (
                                <span
                                    className={
                                        showsName
                                            ? 'text-[11px] leading-[14px] font-medium truncate max-w-[120px]'
                                            : 'sr-only'
                                    }
                                >
                                    {marker.name}
                                </span>
                            ) : null}
                        </Row>
                    </Row>
                );
            })}
            {contextMenu.kind !== 'none' ? (
                <DawContextMenuSurface
                    ref={menuRef}
                    x={contextMenu.x}
                    y={contextMenu.y}
                    xClampOffset={contextMenu.kind === 'empty' ? 140 : 180}
                    yClampOffset={contextMenu.kind === 'empty' ? 40 : 120}
                    onClose={() => setContextMenu({ kind: 'none' })}
                    onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                    }}
                    className="min-w-[140px] p-1"
                    role="menu"
                >
                    {contextMenu.kind === 'empty' ? (
                        <DawMenuButton onClick={handleAddMarker}>
                            Add Marker at Beat {Math.floor(contextMenu.beat)}
                        </DawMenuButton>
                    ) : null}
                    {contextMenu.kind === 'marker' ? (
                        <>
                            <DawMenuButton onClick={handleStartRename}>Rename Marker</DawMenuButton>
                            <DawMenuMutedRow className="px-2">Color</DawMenuMutedRow>
                            <Row align="stretch" gap={1} className="px-2 pb-1">
                                {MARKER_COLORS.map((context) => (
                                    <DawSwatchButton
                                        key={context}
                                        color={context}
                                        onClick={() => {
                                            void executeUserAppAction({
                                                type: 'setMarkerColor',
                                                payload: { markerId: contextMenu.marker.id, color: context },
                                            });
                                            setContextMenu({ kind: 'none' });
                                        }}
                                        aria-label={`Set color ${context}`}
                                    />
                                ))}
                            </Row>
                            <DawMenuSeparator className="mx-1 my-0.5 border-border/50" />
                            <DawMenuButton tone="danger" onClick={handleDeleteMarker}>
                                Delete Marker
                            </DawMenuButton>
                        </>
                    ) : null}
                </DawContextMenuSurface>
            ) : null}
        </TimelineChromeSurface>
    );
};
