import { useRef, useState } from 'react';

import { type WaveformDrawing } from '../renderers/elasticWaveformDrawing';

import { type DragState } from './elasticEditorPanelModel';
import { type ElasticEditorPanelSource } from './useElasticEditorPanelSource';

export function useElasticEditorPanelView(source: ElasticEditorPanelSource) {
    const [zoom, setZoom] = useState(1);
    const [viewScrollLeft, setViewScrollLeft] = useState(0);
    const containerRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const previousDrawingRef = useRef<WaveformDrawing | null>(null);
    const scrolledToWindowRef = useRef<string | null>(null);
    const dragRef = useRef<DragState | null>(null);
    const didDragRef = useRef(false);

    const beatWidth = Math.max(1, 40 * zoom);
    const sourceFrameKey = `${source.clipId ?? ''}:${source.clip?.audioBufferId ?? ''}`;

    return {
        zoom,
        setZoom,
        viewScrollLeft,
        setViewScrollLeft,
        containerRef,
        canvasRef,
        previousDrawingRef,
        scrolledToWindowRef,
        dragRef,
        didDragRef,
        beatWidth,
        sourceFrameKey,
    };
}

export type ElasticEditorPanelView = ReturnType<typeof useElasticEditorPanelView>;
