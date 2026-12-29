import { useRef, useState } from 'react';

import { type EditingTool } from '#/modules/WorkspaceShell/stores';

import { timelineViewStore } from '../../stores/timelineViewStore';
import { buildTimelineRenderModel } from '../../useCases/buildTimelineRenderModel';
import { clearClipSelection } from '../../useCases/clipSelection/clearClipSelection';
import { setClipSelection } from '../../useCases/clipSelection/setClipSelection';
import { setMarqueeSelection } from '../../useCases/clipSelection/setMarqueeSelection';
import { hitTestTrack } from '../../useCases/timelineInteractions/hitTestClip/hitTestTrack';
import { selectTrack } from '../../useCases/toggleTrackState/selectTrack';
import { canvasXToBeat, getContentY } from '../helpers/timelineMouse';
import { collectTimelineRectHits } from '../helpers/timelineRubberBand';

import { type CanvasPoint } from './useTimelineCanvasGeometry';

type ContentPoint = { beat: number; contentY: number };
type RubberBand = { start: ContentPoint; end: CanvasPoint };
type RubberBandTool = Exclude<EditingTool, 'cut' | 'draw' | 'automation'>;
type RubberBandGesture = { tool: RubberBandTool; start: ContentPoint } & (
    { kind: 'pressed'; dragThresholdOrigin: CanvasPoint } | { kind: 'dragging'; end: CanvasPoint }
);

// Shared by release and pointer-leave: both commit from the press point to the
// point of their own event, they just fire on different DOM events.
function commitRubberBand(gesture: RubberBandGesture, end: CanvasPoint): void {
    const view = timelineViewStore.value;
    const model = buildTimelineRenderModel();
    if (!view) {
        return;
    }
    const endBeat = canvasXToBeat(end.x);
    const endContentY = getContentY(end.y, view.scrollY);
    const leftBeat = Math.min(gesture.start.beat, endBeat);
    const rightBeat = Math.max(gesture.start.beat, endBeat);
    const top = Math.min(gesture.start.contentY, endContentY);
    const bottom = Math.max(gesture.start.contentY, endContentY);

    const hits = collectTimelineRectHits({ tracks: model.tracks, top, bottom, leftBeat, rightBeat });

    if (gesture.tool === 'marquee') {
        setMarqueeSelection({ startBeat: leftBeat, endBeat: rightBeat, trackIds: hits.trackIds });
    } else {
        setClipSelection(hits.clipIds);
        setMarqueeSelection(null);
    }
}

/**
 * Owns the marquee/lasso rubber-band gesture: its ephemeral rectangle and the
 * selection it commits. Rect hit resolution stays in the rubber-band helper;
 * this owner decides when a rectangle exists and which selection turns into a
 * marquee range or a clip selection.
 */
export function useTimelineRubberBandGesture() {
    const [rubberBand, setRubberBand] = useState<RubberBand | null>(null);
    const rubberBandRef = useRef<RubberBandGesture | null>(null);

    const getBeatFromX = (x: number): number => canvasXToBeat(x);
    const getScrollY = () => timelineViewStore.value?.scrollY ?? 0;

    const begin = (tool: RubberBandTool, x: number, y: number): void => {
        selectTrack(hitTestTrack(y));
        clearClipSelection();
        rubberBandRef.current = {
            kind: 'pressed',
            tool,
            start: { beat: getBeatFromX(x), contentY: getContentY(y, getScrollY()) },
            dragThresholdOrigin: { x, y },
        };
    };

    const preview = (x: number, y: number): void => {
        const gesture = rubberBandRef.current;
        if (!gesture) {
            return;
        }
        if (
            gesture.kind === 'dragging' ||
            Math.abs(x - gesture.dragThresholdOrigin.x) > 4 ||
            Math.abs(y - gesture.dragThresholdOrigin.y) > 4
        ) {
            const { tool, start } = gesture;
            const end = { x, y };
            rubberBandRef.current = { kind: 'dragging', tool, start, end };
            setRubberBand({ start, end });
        }
    };

    const release = (getEnd: () => CanvasPoint): 'committed' | 'cleared' | null => {
        const gesture = rubberBandRef.current;
        rubberBandRef.current = null;
        setRubberBand(null);
        if (gesture?.kind === 'dragging') {
            commitRubberBand(gesture, getEnd());
            return 'committed';
        }
        if (gesture?.kind === 'pressed' && gesture.tool === 'marquee') {
            setMarqueeSelection(null);
        }
        return gesture ? 'cleared' : null;
    };

    // Pointer leaving the canvas mid-gesture: a rubber-band lasso is the
    // exception to focus-loss cancellation because the canvas fills its container
    // edge-to-edge, so dragging past that edge is the ordinary way to select
    // everything from a point onward — leaving commits exactly like releasing.
    const leave = (getEnd: () => CanvasPoint): boolean => {
        const gesture = rubberBandRef.current;
        if (!gesture) {
            return false;
        }
        if (gesture.kind === 'dragging') {
            commitRubberBand(gesture, getEnd());
        }
        rubberBandRef.current = null;
        setRubberBand(null);
        return true;
    };

    const cancel = (): boolean => {
        const active = rubberBandRef.current !== null;
        rubberBandRef.current = null;
        setRubberBand(null);
        return active;
    };

    const hasActive = (): boolean => rubberBandRef.current !== null;

    return { rubberBand, begin, preview, release, leave, cancel, hasActive };
}
