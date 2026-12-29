import { useRef } from 'react';

import { executeUserAppAction } from '#/modules/Command/useCases';
import { type EditingTool } from '#/modules/WorkspaceShell/stores';

import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { timelineViewStore } from '../../stores/timelineViewStore';
import {
    commitInlineAutomationPaint,
    type CommitInlineAutomationPaintInput,
} from '../../useCases/timelineInteractions/commitInlineAutomationPaint';
import { snapToGrid } from '../../useCases/timelineInteractions/snapToGrid';
import { canvasXToBeat } from '../helpers/timelineMouse';
import {
    handleAutomationTool,
    handleCutTool,
    handleDrawTool,
    paintAutoDragPoint,
    tryPaintSubLane,
} from '../helpers/timelineTools';

/**
 * Owns the tool gestures that paint or create: cut, draw, automation panel points
 * and inline automation sub-lane paint. The tool helpers own hit testing and the
 * registered-action dispatch; this owner keeps their drag refs and the release
 * commit for each gesture.
 */
export function useTimelineEditToolGestures() {
    const autoDragRef = useRef<CommitInlineAutomationPaintInput | null>(null);
    const drawDragRef = useRef<{ trackId: string; startBeat: number; clipType: 'audio' | 'midi' } | null>(null);

    const getScrollY = () => timelineViewStore.value?.scrollY ?? 0;

    const begin = (tool: EditingTool, x: number, y: number, beat: number): boolean => {
        const automationVisibility = timelineEditingStore.value?.automationVisibility;
        if (automationVisibility === 'overlay' && tryPaintSubLane(x, y, autoDragRef)) {
            return true;
        }
        if (tool === 'cut') {
            handleCutTool(x, y, snapToGrid(beat));
            return true;
        }
        if (tool === 'draw') {
            handleDrawTool(x, y, beat, drawDragRef);
            return true;
        }
        if (tool === 'automation') {
            if (automationVisibility === 'panel') {
                handleAutomationTool(y, beat, getScrollY(), autoDragRef);
            }
            return true;
        }
        return false;
    };

    const previewAuto = (x: number, y: number): void => {
        paintAutoDragPoint(x, y, getScrollY(), autoDragRef);
    };

    const commitAuto = (): boolean => {
        if (!autoDragRef.current) {
            return false;
        }
        commitInlineAutomationPaint(autoDragRef.current);
        autoDragRef.current = null;
        return true;
    };

    const commitDraw = (x: number): boolean => {
        if (!drawDragRef.current) {
            return false;
        }
        const endBeat = Math.ceil(canvasXToBeat(x));
        const { startBeat, trackId: drawTrackId, clipType: drawClipType } = drawDragRef.current;
        const state1 = Math.min(startBeat, endBeat);
        const length = Math.max(1, Math.max(startBeat, endBeat) - state1);

        // Dispatched through the registered action (#3641), not pushUndoEntry:
        // the handler plans the ripple insert before adding the clip, writes
        // both, and records the same 'Draw clip' / 'Draw clip (ripple)' history
        // entry, so admission refusals surface instead of vanishing. A disabled
        // or no-shift ripple degrades to a plain draw inside the handler, and a
        // refused add mints no entry.
        void executeUserAppAction({
            type: 'drawClip',
            payload: {
                trackId: drawTrackId,
                startBeat: state1,
                endBeat: state1 + length,
                name: `Clip ${state1}`,
                type: drawClipType,
                ripple: timelineEditingStore.value?.rippleEditing ?? false,
            },
        });
        drawDragRef.current = null;
        return true;
    };

    const hasActiveAuto = (): boolean => autoDragRef.current !== null;
    const hasActiveDraw = (): boolean => drawDragRef.current !== null;
    const hasActive = (): boolean => hasActiveAuto() || hasActiveDraw();

    const cancel = (): boolean => {
        const active = hasActive();
        autoDragRef.current = null;
        drawDragRef.current = null;
        return active;
    };

    return { begin, previewAuto, commitAuto, commitDraw, hasActiveAuto, hasActiveDraw, hasActive, cancel };
}
