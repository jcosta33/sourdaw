import { type RefObject, useEffect, useRef } from 'react';

import { useFontRevision } from '#/components/useFontRevision';

import { drawNotePropertyLane } from '../../../renderers/notePropertyLane/notePropertyLaneRenderer';

import { type LaneNoteEntry, type MidiNote, type NoteCurvePoint } from './notePropertyLaneModel';

type NotePropertyLaneRendererOptions = {
    scrollRef: RefObject<HTMLElement | null>;
    laneNotes: LaneNoteEntry[];
    selectedNoteIds: ReadonlySet<string>;
    beatWidth: number;
    colorForClip: (clipId: string) => string;
    getValue: (note: MidiNote) => number;
    getCurve?: (note: MidiNote) => readonly NoteCurvePoint[] | undefined;
    label: string;
};

export type NotePropertyLaneCanvasRefs = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    containerRef: RefObject<HTMLDivElement | null>;
};

/**
 * Owns the canvas/container refs and paints whenever the visible slice, the
 * selection or the values change. Passive, not layout: React attaches a host
 * ref only after the layout effects of everything below it have run, so
 * `scrollRef` — owned by an ancestor — is still null during this hook's layout
 * phase. A passive effect runs after the whole commit, when it is attached.
 */
export const useNotePropertyLaneRenderer = (options: NotePropertyLaneRendererOptions): NotePropertyLaneCanvasRefs => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const { scrollRef, laneNotes, selectedNoteIds, beatWidth, colorForClip, getValue, getCurve, label } = options;
    const fontRevision = useFontRevision();

    useEffect(() => {
        const canvas = canvasRef.current;
        const container = containerRef.current;
        const scrollEl = scrollRef.current;
        if (!canvas || !container) {
            return undefined;
        }

        const draw = (): void => {
            drawNotePropertyLane({
                canvas,
                container,
                scrollElement: scrollEl,
                laneNotes,
                selectedNoteIds,
                beatWidth,
                label,
                getValue,
                getCurve,
                colorForClip,
            });
        };

        draw();

        // The drawn window moves with the scroll offset and its width with the
        // panel, so both have to repaint — neither goes through React.
        let observer: ResizeObserver | null = null;
        if (scrollEl) {
            scrollEl.addEventListener('scroll', draw, { passive: true });
            if (typeof ResizeObserver !== 'undefined') {
                observer = new ResizeObserver(draw);
                observer.observe(scrollEl);
            }
        }
        return () => {
            scrollEl?.removeEventListener('scroll', draw);
            observer?.disconnect();
        };
    }, [laneNotes, selectedNoteIds, beatWidth, colorForClip, getValue, getCurve, label, scrollRef, fontRevision]);

    return { canvasRef, containerRef };
};
