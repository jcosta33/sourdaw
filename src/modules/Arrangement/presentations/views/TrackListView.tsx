import {
    type ReactElement,
    type CSSProperties,
    type KeyboardEvent,
    type MouseEvent,
    type PointerEvent,
    type SyntheticEvent,
    useRef,
    useState,
    useLayoutEffect,
} from 'react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { Stack } from '#/components/layout';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { automationStore } from '#/modules/Automation/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { isKeyboardEditableTarget } from '#/modules/CommandInterface/useCases';
import { setWorkspaceMode } from '#/modules/WorkspaceShell/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { getInlineAutomationRows } from '../../models/InlineAutomationRows';
import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { timelineViewStore, setScrollY } from '../../stores/timelineViewStore';
import { describeTrackRemoval } from '../../useCases/describeTrackRemoval';
import { getTimelineRowTracks } from '../../useCases/getTimelineRowTracks';
import { selectTrack } from '../../useCases/toggleTrackState/selectTrack';
import { getTabStopTrackId } from '../helpers/getTabStopTrackId';
import { isFromOutsideElement } from '../helpers/isFromOutsideElement';
import {
    getDrawnRow,
    getDrawnRowIds,
    restoreTrackListFocusAfterKeyboardRemoval,
    useTrackListFocusRestore,
} from '../hooks/useTrackListFocusRestore';
import { useTracks } from '../hooks/useTracks';

import { focusTrackRow } from './TrackHeader/openTrackMenu';
import { TrackListHeader } from './TrackListHeader';
import { TrackListRow } from './TrackListRow';

/** Scrolls only this list: `scrollIntoView` would also scroll every ancestor that clips the row. */
function revealRow(scroller: Element, row: Element): void {
    const view = scroller.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    const above = view.top - box.top;
    if (above > 0) {
        scroller.scrollTop -= above;
        return;
    }
    const below = box.bottom - view.bottom;
    if (below > 0) {
        // A row taller than the list keeps its top in view.
        scroller.scrollTop += Math.min(below, -above);
    }
}

/**
 * A row, or a control inside one, hands the keyboard on to the row taking the selection, so the next key acts
 * on what is selected. A key from anywhere else leaves focus where it is.
 */
function carryRowFocus(scroller: Element, from: Element, trackId: string): void {
    const grid = from.closest('[data-track-id]')?.parentElement;
    if (!grid) {
        return;
    }
    const row = getDrawnRow(grid, trackId);
    if (row) {
        focusTrackRow(row);
        revealRow(scroller, row);
    }
}

/**
 * Both columns scroll the same range when the header list ends with exactly the
 * strip the canvas lacks below it (scrollbar, scratch pad). Until the canvas
 * has reported a viewport there is nothing to measure against.
 */
function getHeaderSpacerHeight(scrollerHeight: number, canvasViewportHeight: number): number {
    if (canvasViewportHeight <= 0) {
        return 0;
    }
    return Math.max(0, scrollerHeight - canvasViewportHeight);
}

/**
 * A finger can hover nothing, yet Chrome hovers what it taps before it clicks, so a key drawn then would
 * take the tap. The list is marked from a touch press until another pointer moves, and `main.css` draws no
 * hover on a marked list. The mark reads `pressing` until the tap has its click or turns into a scroll, then
 * `used`, and only then does the list draw what a row draws without hover. It is written to the DOM to be
 * in place before that click.
 */
function markTouchPress(event: PointerEvent<HTMLDivElement>): void {
    if (isFromOutsideElement(event)) {
        return;
    }
    // A list already `used` stays so: what it draws is on screen, and this press may be for it.
    if (event.pointerType !== 'touch' || event.currentTarget.hasAttribute('data-touch-pointer')) {
        return;
    }
    // A key under a finger in a row the mouse rests on is on screen: a mark would hide it before its click.
    if (pressesKeyOfHoveredRow(event.target)) {
        return;
    }
    event.currentTarget.setAttribute('data-touch-pointer', 'pressing');
}

function pressesKeyOfHoveredRow(target: EventTarget): boolean {
    const key = target instanceof Element ? target.closest('button') : null;
    const row = key?.closest('[data-track-id]');
    return row?.matches(':hover') ?? false;
}

/**
 * For the scroll area and the grid, where no row shows the focus. An outline, drawn inside the edge:
 * the rows would cover an inset ring.
 */
const LIST_FOCUS_CLASS = 'focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring';

/** A click has its target by now, and a cancelled press gets none, so nothing drawn here can take the tap. */
function markTouchUsed(event: SyntheticEvent<HTMLDivElement>): void {
    if (isFromOutsideElement(event)) {
        return;
    }
    if (event.currentTarget.getAttribute('data-touch-pointer') === 'pressing') {
        event.currentTarget.setAttribute('data-touch-pointer', 'used');
    }
}

function clearTouchPointer(event: PointerEvent<HTMLDivElement>): void {
    if (isFromOutsideElement(event) || event.pointerType === 'touch') {
        return;
    }
    event.currentTarget.removeAttribute('data-touch-pointer');
}

export const TrackListView = ({
    style,
    extraHeaderHeight = 0,
    onAddChord,
}: {
    style?: CSSProperties;
    extraHeaderHeight?: number;
    onAddChord?: (opener: HTMLElement | null) => void;
}): ReactElement => {
    const { tracks, selectedTrackId } = useTracks();
    const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
    const dragTrackIdRef = useRef<string | null>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const gridRef = useRef<HTMLDivElement>(null);
    const isSyncingRef = useRef(false);
    const scrollRafRef = useRef<number | null>(null);
    const editing = useStoreSelector(timelineEditingStore, (state) => state);
    const inlineAutomationVisible = editing?.automationVisibility === 'overlay';
    const automationLanes = useStoreSelector(automationStore, (state) =>
        inlineAutomationVisible ? state?.lanes : undefined
    );

    // Subscribe to scrollY alone — reading the whole TimelineViewState would
    // re-render this non-virtualised header tree on every pixelsPerBeat /
    // scrollX / autoScrollEnabled change.
    const scrollY = useStoreSelector(timelineViewStore, (state) => state?.scrollY ?? 0);
    const canvasViewportHeight = useStoreSelector(timelineViewStore, (state) => state?.viewportHeight ?? 0);
    const [scrollerHeight, setScrollerHeight] = useState(0);

    useLayoutEffect(() => {
        const el = scrollRef.current;
        if (!el) {
            return;
        }
        if (Math.abs(el.scrollTop - scrollY) > 1) {
            isSyncingRef.current = true;
            el.scrollTop = scrollY;
            requestAnimationFrame(() => {
                isSyncingRef.current = false;
            });
        }
    }, [scrollY]);

    // Coalesce native scroll events to one store write per animation frame so a
    // fast scroll doesn't dispatch setScrollY on every pixel.
    const handleScroll = () => {
        if (isSyncingRef.current) {
            return;
        }
        if (scrollRafRef.current !== null) {
            return;
        }
        scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = null;
            const el = scrollRef.current;
            if (!el) {
                return;
            }
            // The timeline canvas owns the store's viewport height; the spacer
            // gives this list the same scroll range, so scrollTop maps
            // straight onto the shared offset.
            setScrollY(el.scrollTop);
        });
    };

    useLayoutEffect(() => {
        const el = scrollRef.current;
        if (!el) {
            return undefined;
        }
        setScrollerHeight(el.clientHeight);
        const observer = new ResizeObserver((entries) => {
            for (const entry of entries) {
                setScrollerHeight(entry.contentRect.height);
            }
        });
        observer.observe(el);
        return () => observer.disconnect();
    }, []);

    useLayoutEffect(() => {
        return () => {
            if (scrollRafRef.current !== null) {
                cancelAnimationFrame(scrollRafRef.current);
                scrollRafRef.current = null;
            }
        };
    }, []);

    const showHiddenTracks = editing?.showHiddenTracks ?? false;
    const visibleTracks = getTimelineRowTracks(tracks, showHiddenTracks);
    const automationRows = getInlineAutomationRows(visibleTracks, automationLanes ?? [], editing);

    const tabStopTrackId = getTabStopTrackId(visibleTracks, selectedTrackId);
    const { onFocus: handleRowFocus, onBlur: handleRowBlur } = useTrackListFocusRestore(
        gridRef,
        visibleTracks.map((track) => track.id)
    );

    const handleDragStart = (trackId: string) => {
        dragTrackIdRef.current = trackId;
    };

    const handleDrop = (index: number) => {
        if (dragTrackIdRef.current) {
            const globalIndex = tracks.findIndex((time) => time.id === visibleTracks[index]?.id);
            if (globalIndex >= 0) {
                void executeUserAppAction({
                    type: 'reorderTrack',
                    payload: { trackId: dragTrackIdRef.current, newIndex: globalIndex },
                });
            }
        }
        dragTrackIdRef.current = null;
        setDragOverIndex(null);
    };

    const handleDragEnd = () => {
        dragTrackIdRef.current = null;
        setDragOverIndex(null);
    };

    // The grid owns selection for both inputs: the keyboard in `handleKeyDown`,
    // the pointer through the row a click lands in.
    const handleRowClick = (event: MouseEvent<HTMLDivElement>): void => {
        // The track id identifies the owning TrackListRow even when a header control is the target.
        const row = event.target instanceof Element ? event.target.closest('[data-track-id]') : null;
        const trackId = row?.getAttribute('data-track-id');
        if (trackId) {
            selectTrack(trackId);
        }
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        // Keystrokes typed into an inline editor (track rename) bubble to
        // this container; they must edit text, not navigate or delete —
        // the same gate the global shortcut layer applies to itself.
        const target = event.target as HTMLElement;
        if (isFromOutsideElement(event) || isKeyboardEditableTarget(target)) {
            return;
        }

        // -1 when nothing is selected or the selection is not drawn: Down then
        // selects the first drawn row (the tab stop) and Up the last.
        const currentIndex = visibleTracks.findIndex((time) => time.id === selectedTrackId);
        const selectByArrow = (trackId: string): void => {
            selectTrack(trackId);
            carryRowFocus(event.currentTarget, target, trackId);
        };

        if (event.key === 'ArrowDown') {
            event.preventDefault();
            if (currentIndex < visibleTracks.length - 1) {
                selectByArrow(visibleTracks[currentIndex + 1]!.id);
            }
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            if (currentIndex > 0) {
                selectByArrow(visibleTracks[currentIndex - 1]!.id);
            } else if (currentIndex === -1 && visibleTracks.length > 0) {
                selectByArrow(visibleTracks[visibleTracks.length - 1]!.id);
            }
        } else if (event.key === 'Enter' && selectedTrackId && !target.closest('button')) {
            // A button's Enter is left to the shortcut layer, which knows whether it presses the button.
            event.preventDefault();
            // Claim the key: it would otherwise bubble to the window layer, where Enter also stops playback.
            event.stopPropagation();
            setWorkspaceMode('clip');
        }
    };

    const claimDestructiveKey = (event: KeyboardEvent<HTMLDivElement>) => {
        // The inline rename input sits inside this subtree too; its
        // keystrokes must edit text, not delete the track.
        const target = event.target as HTMLElement;
        if (isFromOutsideElement(event) || isKeyboardEditableTarget(target)) {
            return;
        }

        if (event.key === 'Delete' || event.key === 'Backspace') {
            if (selectedTrackId) {
                // Claim the key for every selected case: this cuts the
                // bubble path to the window-level shortcut layer whenever
                // the track list owns the gesture — visible or not, and
                // whatever the confirmation below resolves to
                // (stopPropagation cannot be called after the await). The
                // confirmation opens only for a track the list can show,
                // so a selected-but-hidden track (master, child of a
                // collapsed folder) is a no-op rather than an unconfirmed
                // clip deletion. The handler sits on the outermost
                // element, so the header band beside the list is covered
                // as well as the rows.
                event.preventDefault();
                event.stopPropagation();
                const track = visibleTracks.find((time) => time.id === selectedTrackId);
                if (track) {
                    const originalGrid = gridRef.current;
                    const trackId = selectedTrackId;
                    void (async () => {
                        const ok = await confirmUser(describeTrackRemoval(track));
                        if (ok) {
                            const previousRowIds = originalGrid ? getDrawnRowIds(originalGrid) : [];
                            // Same gesture as the context menu's Delete Track,
                            // so it takes the same undoable route: the bare
                            // `removeTrack` use case captures nothing for undo.
                            void executeUserAppAction(
                                {
                                    type: 'removeTrack',
                                    payload: { trackId },
                                },
                                {
                                    onCommitted: () => {
                                        restoreTrackListFocusAfterKeyboardRemoval(
                                            originalGrid,
                                            trackId,
                                            previousRowIds
                                        );
                                    },
                                }
                            );
                        }
                    })();
                }
            }
        }
    };

    return (
        <Stack
            shrink={false}
            className="@container/track-column h-full bg-surface-well"
            style={style}
            data-onboarding="track-list"
            onKeyDown={claimDestructiveKey}
        >
            <TrackListHeader height={extraHeaderHeight} onAddChord={onAddChord} />
            {/* The handlers sit on this wrapper, not the grid: a focusable grid would take focus from a click on empty space and claim keys meant for the window shortcut layer. */}
            <div
                ref={scrollRef}
                role="presentation"
                // The timeline's vertical scrollbar shows this list's offset too, so the rows take the whole
                // width. Important, to win over `main.css`'s unlayered `scrollbar-width` rules.
                className={`min-h-0 flex-[1_1_0px] overflow-y-auto overflow-x-hidden [scrollbar-width:none]! ${LIST_FOCUS_CLASS}`}
                onScroll={handleScroll}
                onKeyDown={(event) => {
                    if (!event.defaultPrevented) {
                        handleKeyDown(event);
                    }
                }}
                onClick={handleRowClick}
            >
                <div
                    ref={gridRef}
                    role="grid"
                    aria-label="Track list"
                    // Folder rows lay themselves out by this width.
                    className={`@container/track-list ${LIST_FOCUS_CLASS}`}
                    tabIndex={visibleTracks.length === 0 ? -1 : undefined}
                    onFocus={handleRowFocus}
                    onBlur={handleRowBlur}
                    onPointerDownCapture={markTouchPress}
                    onClickCapture={markTouchUsed}
                    onPointerCancelCapture={markTouchUsed}
                    onPointerMoveCapture={clearTouchPointer}
                    onPointerEnter={clearTouchPointer}
                >
                    {visibleTracks.map((track, index) => (
                        <TrackListRow
                            key={track.id}
                            track={track}
                            isSelected={track.id === selectedTrackId}
                            isTabStop={track.id === tabStopTrackId}
                            isDragOver={dragOverIndex === index}
                            automationLanes={automationRows.get(track.id)}
                            onDragStart={() => handleDragStart(track.id)}
                            onDragOver={() => setDragOverIndex(index)}
                            onDrop={() => handleDrop(index)}
                            onDragEnd={handleDragEnd}
                        />
                    ))}

                    {tracks.length === 0 ? (
                        <div className="p-4">
                            <DawEmptyState
                                compact
                                title="No tracks yet"
                                description='Click + to add a track, or type "add audio track".'
                            />
                        </div>
                    ) : null}
                </div>
                <div
                    aria-hidden="true"
                    data-testid="track-list-scrollbar-spacer"
                    className="shrink-0"
                    style={{ height: getHeaderSpacerHeight(scrollerHeight, canvasViewportHeight) }}
                />
            </div>
        </Stack>
    );
};
