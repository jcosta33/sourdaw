import { type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { type NoteBlob } from '#/modules/Knead/stores';

import { PITCH_RAIL_WIDTH, RULER_HEIGHT } from '../../../helpers/pianoRollConstants';
import {
    getLogicalCanvasWidth,
    getVisibleBlobSpan,
    KNEAD_PIXELS_PER_SECOND,
    type SourceWindow,
} from '../kneadWindowGeometry';
import { useScrollerSize } from '../waveform/useWaveformViewport';

import {
    KNEAD_STRIP_HEIGHT,
    type KneadView,
    getKneadContentHeight,
    kneadCentsToY,
    resolveKneadOpeningRow,
    resolveKneadRowHeight,
} from './kneadEditorModel';

/** Room left before a note the view scrolls to. */
const REVEAL_MARGIN = 8;

type UseKneadViewportOptions = {
    clipId: string;
    scrollerRef: RefObject<HTMLDivElement | null>;
    blobs: readonly NoteBlob[];
    zoom: number;
    window: SourceWindow;
};

export type KneadViewport = {
    view: KneadView;
    contentHeight: number;
    /** The width of the whole clip, never under the visible width. */
    timeWidth: number;
    handleScroll: () => void;
    revealBlob: (blob: NoteBlob) => void;
};

/** The height of the rows between the ruler and the strip. */
const rowsHeightOf = (viewportHeight: number): number => viewportHeight - RULER_HEIGHT - KNEAD_STRIP_HEIGHT;

/** The view opens on the notes the clip shows, or on all of them where it shows none. */
function openingRowOf(blobs: readonly NoteBlob[], window: SourceWindow, pixelsPerSecond: number): number {
    const shown = blobs.filter((blob) => getVisibleBlobSpan(blob, window, pixelsPerSecond) !== null);
    if (shown.length === 0) {
        return resolveKneadOpeningRow(blobs);
    }
    return resolveKneadOpeningRow(shown);
}

/** Scrolls as little as it must, only along the directions in which the note is out of sight. */
function scrollToBlob(scroller: HTMLElement, view: KneadView, blob: NoteBlob): void {
    const rowTop = kneadCentsToY(view, blob.pitchCenterCents) - view.rowHeight / 2;
    if (rowTop < RULER_HEIGHT || rowTop + view.rowHeight > view.height - KNEAD_STRIP_HEIGHT) {
        const middle = RULER_HEIGHT + rowsHeightOf(view.height) / 2;
        scroller.scrollTop = Math.max(0, view.scrollTop + rowTop + view.rowHeight / 2 - middle);
    }

    const sinceStart = Math.max(blob.startTime, view.window.startSeconds) - view.window.startSeconds;
    const startX = sinceStart * view.pixelsPerSecond;
    if (startX < view.scrollLeft || startX > view.scrollLeft + view.width - REVEAL_MARGIN) {
        scroller.scrollLeft = Math.max(0, startX - REVEAL_MARGIN);
    }
}

export const useKneadViewport = (options: UseKneadViewportOptions): KneadViewport => {
    const { clipId, scrollerRef, blobs, zoom, window } = options;
    const { startSeconds, endSeconds } = window;
    const size = useScrollerSize(scrollerRef);
    const [scroll, setScroll] = useState({ left: 0, top: 0 });
    // The truth of the view: the source second at its left edge, from the clip's start, and its middle row.
    const leftSecondsRef = useRef(0);
    const middleRowRef = useRef(0);
    const placedRef = useRef<{ clipId: string; hasNotes: boolean } | null>(null);

    const rowHeight = resolveKneadRowHeight(size.height);
    const pixelsPerSecond = KNEAD_PIXELS_PER_SECOND * zoom;
    const width = Math.max(0, size.width - PITCH_RAIL_WIDTH);
    const view: KneadView = {
        width,
        height: size.height,
        rowHeight,
        scrollLeft: scroll.left,
        scrollTop: scroll.top,
        pixelsPerSecond,
        window,
    };

    useLayoutEffect(() => {
        const scroller = scrollerRef.current;
        if (!scroller || size.height <= 0) {
            return;
        }
        // The view opens on the notes once, when a clip first has them; editing one never moves it.
        const placed = placedRef.current;
        const hasNotes = blobs.length > 0;
        if (placed?.clipId !== clipId || (hasNotes && !placed.hasNotes)) {
            leftSecondsRef.current = 0;
            middleRowRef.current = openingRowOf(blobs, { startSeconds, endSeconds }, pixelsPerSecond);
            placedRef.current = { clipId, hasNotes };
        }
        scroller.scrollLeft = leftSecondsRef.current * pixelsPerSecond;
        scroller.scrollTop = Math.max(0, middleRowRef.current * rowHeight - rowsHeightOf(size.height) / 2);
        setScroll((current) => {
            if (current.left === scroller.scrollLeft && current.top === scroller.scrollTop) {
                return current;
            }
            return { left: scroller.scrollLeft, top: scroller.scrollTop };
        });
    }, [clipId, blobs, startSeconds, endSeconds, pixelsPerSecond, rowHeight, size, scrollerRef]);

    const handleScroll = (): void => {
        const scroller = scrollerRef.current;
        if (!scroller) {
            return;
        }
        leftSecondsRef.current = scroller.scrollLeft / pixelsPerSecond;
        middleRowRef.current = (scroller.scrollTop + rowsHeightOf(size.height) / 2) / rowHeight;
        setScroll({ left: scroller.scrollLeft, top: scroller.scrollTop });
    };

    const revealBlob = (blob: NoteBlob): void => {
        const scroller = scrollerRef.current;
        if (!scroller || size.height <= 0) {
            return;
        }
        scrollToBlob(scroller, view, blob);
        handleScroll();
    };

    return {
        view,
        contentHeight: getKneadContentHeight(rowHeight),
        timeWidth: Math.max(width, getLogicalCanvasWidth(window.endSeconds - window.startSeconds, zoom)),
        handleScroll,
        revealBlob,
    };
};
