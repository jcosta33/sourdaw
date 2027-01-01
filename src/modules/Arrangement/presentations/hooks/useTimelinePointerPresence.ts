import { useRef, useState } from 'react';

import { collaborationStore } from '#/modules/Collaboration/stores';
import { broadcastPresence } from '#/modules/Collaboration/useCases';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';

import { timelineViewStore } from '../../stores/timelineViewStore';
import { buildTimelineRenderModel } from '../../useCases/buildTimelineRenderModel';
import { getTrackAtY as getTrackAtYHelper } from '../../useCases/timelineInteractions/getTrackAtY';
import { hitTestClipEdge } from '../../useCases/timelineInteractions/hitTestClipEdge';
import { canvasXToBeat, getContentY } from '../helpers/timelineMouse';

/**
 * Owns the pointer's passive feedback: the throttled collaborator cursor
 * broadcast, the hover cursor over clip edges, and the cursor label for the
 * active tool. It never starts a gesture or writes project state.
 */
export function useTimelinePointerPresence() {
    const [hoverCursor, setHoverCursor] = useState<string | null>(null);
    const lastPresenceBroadcastRef = useRef<number>(0);

    const getActiveTool = () => workspaceStore.value?.activeTool ?? 'select';
    const getScrollY = () => timelineViewStore.value?.scrollY ?? 0;

    const update = (x: number, y: number, dragging: boolean): void => {
        // Broadcast cursor presence to collaborators (~10 Hz throttle)
        if (collaborationStore.value?.isEnabled) {
            const now = performance.now();
            if (now - lastPresenceBroadcastRef.current > 100) {
                lastPresenceBroadcastRef.current = now;
                const cursorBeat = canvasXToBeat(x);
                // The rendered rows, not the raw store list: collapsed children
                // and the master row are not laid out.
                const tracks = buildTimelineRenderModel().tracks;
                const contentY = getContentY(y, getScrollY());
                const trackHit = getTrackAtYHelper(tracks, Math.max(0, contentY));
                // §fix-9 — Cursor-only delta: omit playheadBeat so it doesn't
                // overwrite the value the playhead heartbeat keeps current.
                broadcastPresence({
                    cursorBeat,
                    cursorTrackId: trackHit?.id ?? null,
                });
            }
        }

        // Hover cursor (no active drag). The loop-region drag lives in
        // BeatRulerBar, not here.
        if (!dragging) {
            if (getActiveTool() === 'select') {
                const edgeHit = hitTestClipEdge(x, y);
                setHoverCursor(edgeHit && edgeHit.edge !== 'body' ? 'ew-resize' : null);
            } else {
                setHoverCursor(null);
            }
        }
    };

    const getCursor = (): string => {
        if (hoverCursor) {
            return hoverCursor;
        }
        switch (getActiveTool()) {
            case 'cut':
                return 'crosshair';
            case 'draw':
                return 'cell';
            case 'automation':
                return 'crosshair';
            case 'stretch':
                return 'ew-resize';
            case 'marquee':
            case 'select':
            default:
                return 'default';
        }
    };

    return { update, getCursor };
}
