import {
    type Dispatch,
    type KeyboardEvent,
    type MouseEvent,
    type PointerEvent,
    type SetStateAction,
    type UIEvent,
    useDebugValue,
} from 'react';

import {
    addManualWarpMarker,
    removeWarpMarker,
    removeWarpMarkers,
    setStretchMode,
    toggleWarpMarkerLock,
} from '#/modules/Arrangement/useCases';

import { type WarpAlgorithm } from '../../stores/audioWarp';
import { type ElasticEditorTool } from '../../stores/elasticAudio';
import { setDefaultAlgorithm } from '../../useCases/audioWarping/setDefaultAlgorithm';
import { detectElasticEditorTransients } from '../../useCases/elasticAudio/detectElasticEditorTransients';
import { readReportedTransientDetectionReason } from '../../useCases/elasticAudio/readReportedTransientDetectionReason';
import { selectElasticMarkers } from '../../useCases/elasticAudio/selectElasticMarkers';
import { setElasticSensitivity } from '../../useCases/elasticAudio/setElasticSensitivity';
import { setElasticTool } from '../../useCases/elasticAudio/setElasticTool';
import { quantizeTransients } from '../../useCases/quantizeTransients';
import { visibleMarkers, type WarpMarkerView } from '../renderers/elasticWaveformDrawing';

import { shouldIgnoreElasticKeyEvent, snapToGrid, type StretchMode } from './elasticEditorPanelModel';
import { type ElasticEditorPanelSource } from './useElasticEditorPanelSource';
import { type ElasticEditorPanelView } from './useElasticEditorPanelView';

export type ElasticEditorActionsContext = ElasticEditorPanelSource &
    ElasticEditorPanelView & {
        setDetectionStatus: Dispatch<SetStateAction<string>>;
        detectRequest: { current: number };
    };

export type ElasticEditorActions = {
    onPanelKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
    onDetect: () => void;
    onQuantize: () => void;
    onToolClick: (tool: ElasticEditorTool) => void;
    onSensitivityChange: (value: number) => void;
    onStretchMode: (mode: StretchMode) => void;
    onAlgorithm: (algorithm: WarpAlgorithm) => void;
    onPointerDown: (event: PointerEvent<HTMLCanvasElement>) => void;
    onPointerMove: (event: PointerEvent<HTMLCanvasElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLCanvasElement>) => void;
    cancelMarkerDrag: () => void;
    finishMarkerDrag: () => void;
    onContextMenu: (event: MouseEvent<HTMLCanvasElement>) => void;
    onScroll: (event: UIEvent<HTMLDivElement>) => void;
};

function handlePanelKeyDown(context: ElasticEditorActionsContext, event: KeyboardEvent<HTMLDivElement>): void {
    const clipId = context.clipId;
    if (clipId === null || !context.elasticState.openClipId || shouldIgnoreElasticKeyEvent(event)) {
        return;
    }
    switch (event.key) {
        case 't':
        case 'T':
            setElasticTool('add-marker');
            break;
        case 'g':
        case 'G':
            void quantizeTransients(clipId, context.snapValue, context.transientSensitivity);
            break;
        case 'Delete':
        case 'Backspace':
            void removeWarpMarkers(clipId, context.elasticState.selectedMarkerIds);
            break;
        default:
            return;
    }
    event.preventDefault();
}

async function runElasticDetection(context: ElasticEditorActionsContext, clipId: string): Promise<void> {
    const request = ++context.detectRequest.current;
    context.setDetectionStatus('Detecting…');
    let completed: boolean;
    try {
        completed = await detectElasticEditorTransients(clipId, context.transientSensitivity);
    } catch (error) {
        if (request === context.detectRequest.current) {
            context.setDetectionStatus(
                readReportedTransientDetectionReason(error) ?? 'Detection cancelled or failed. Try again.'
            );
        }
        return;
    }
    if (request === context.detectRequest.current) {
        context.setDetectionStatus(completed ? 'Detection complete' : '');
    }
}

function beginDetect(context: ElasticEditorActionsContext): void {
    const clipId = context.clipId;
    if (clipId === null) {
        return;
    }
    void runElasticDetection(context, clipId);
}

async function runElasticSensitivityUpdate(context: ElasticEditorActionsContext, value: number): Promise<void> {
    const request = ++context.detectRequest.current;
    context.setDetectionStatus('Detecting…');
    try {
        await setElasticSensitivity(value);
    } catch {
        if (request === context.detectRequest.current) {
            context.setDetectionStatus('Detection cancelled or failed. Try again.');
        }
        return;
    }
    if (request === context.detectRequest.current) {
        context.setDetectionStatus('');
    }
}

function changeSensitivity(context: ElasticEditorActionsContext, value: number): void {
    void runElasticSensitivityUpdate(context, value);
}

function hitTestMarker(context: ElasticEditorActionsContext, x: number): WarpMarkerView | null {
    const container = context.containerRef.current;
    const markers = visibleMarkers(
        context.warpState.markers,
        context.beatWidth,
        container?.scrollLeft ?? context.viewScrollLeft,
        container?.clientWidth ?? 0
    );
    return markers.find((marker) => Math.abs(marker.warpedBeat * context.beatWidth - x) < 8) ?? null;
}

function getCanvasX(context: ElasticEditorActionsContext, event: { clientX: number }): number {
    const canvas = context.canvasRef.current;
    if (!canvas) {
        return 0;
    }
    const rect = canvas.getBoundingClientRect();
    return event.clientX - rect.left;
}

function pointerDown(context: ElasticEditorActionsContext, event: PointerEvent<HTMLCanvasElement>): void {
    const clipId = context.clipId;
    if (clipId === null) {
        return;
    }
    event.currentTarget.focus({ preventScroll: true });
    const x = getCanvasX(context, event);
    const hit = hitTestMarker(context, x);
    const tool = context.elasticState.tool;

    if (tool === 'add-marker') {
        if (!hit) {
            void addManualWarpMarker({ clipId, beat: x / context.beatWidth });
        }
        return;
    }
    if (tool === 'remove-marker') {
        if (hit) {
            void removeWarpMarker(clipId, hit.id);
        }
        return;
    }
    if (tool === 'lock-marker') {
        if (hit) {
            void toggleWarpMarkerLock(clipId, hit.id);
        }
        return;
    }

    if (hit) {
        context.markerDrag.begin(hit.id);
        context.dragRef.current = {
            markerId: hit.id,
            pointerId: event.pointerId,
            altKey: event.altKey,
            ctrlKey: event.ctrlKey,
            startOriginalBeat: hit.originalBeat,
            startWarpedBeat: hit.warpedBeat,
        };
        context.didDragRef.current = false;
        (event.target as HTMLCanvasElement).setPointerCapture(event.pointerId);
        selectElasticMarkers([hit.id]);
    }
}

function pointerMove(context: ElasticEditorActionsContext, event: PointerEvent<HTMLCanvasElement>): void {
    const drag = context.dragRef.current;
    if (!drag) {
        return;
    }
    context.didDragRef.current = true;
    const x = getCanvasX(context, event);
    const beatRaw = Math.max(0, x / context.beatWidth);
    const beat = drag.ctrlKey || event.ctrlKey ? snapToGrid(beatRaw, context.snapValue) : beatRaw;
    const movesOriginal = drag.altKey || event.altKey;
    if (movesOriginal) {
        context.markerDrag.move(drag.markerId, { originalBeat: beat });
    } else {
        context.markerDrag.move(drag.markerId, { warpedBeat: beat });
    }
}

function finishMarkerDrag(context: ElasticEditorActionsContext): void {
    const drag = context.dragRef.current;
    if (!drag) {
        return;
    }
    context.dragRef.current = null;
    context.markerDrag.release(drag.markerId);
}

function pointerUp(context: ElasticEditorActionsContext, event: PointerEvent<HTMLCanvasElement>): void {
    const drag = context.dragRef.current;
    if (drag) {
        (event.target as HTMLCanvasElement).releasePointerCapture(drag.pointerId);
    }
    finishMarkerDrag(context);
}

function cancelMarkerDrag(context: ElasticEditorActionsContext): void {
    context.dragRef.current = null;
    context.markerDrag.cancel();
}

function reportScroll(context: ElasticEditorActionsContext, event: UIEvent<HTMLDivElement>): void {
    context.setViewScrollLeft((event.target as HTMLDivElement).scrollLeft);
}

export function useElasticEditorActions(context: ElasticEditorActionsContext): ElasticEditorActions {
    const actions: ElasticEditorActions = {
        onPanelKeyDown: (event) => handlePanelKeyDown(context, event),
        onDetect: () => beginDetect(context),
        onQuantize: () => {
            if (context.clipId !== null) {
                void quantizeTransients(context.clipId, context.snapValue, context.transientSensitivity);
            }
        },
        onToolClick: (tool) => setElasticTool(tool),
        onSensitivityChange: (value) => changeSensitivity(context, value),
        onStretchMode: (mode) => {
            if (context.clipId !== null) {
                void setStretchMode(context.clipId, mode);
            }
        },
        onAlgorithm: (algorithm) => setDefaultAlgorithm(algorithm),
        onPointerDown: (event) => pointerDown(context, event),
        onPointerMove: (event) => pointerMove(context, event),
        onPointerUp: (event) => pointerUp(context, event),
        cancelMarkerDrag: () => cancelMarkerDrag(context),
        finishMarkerDrag: () => finishMarkerDrag(context),
        onContextMenu: (event) => event.preventDefault(),
        onScroll: (event) => reportScroll(context, event),
    };
    useDebugValue(actions);
    return actions;
}
