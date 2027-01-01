import { type ReactElement, useEffect, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';

import { describeActiveNotes } from './pianoModelGeometry';
import { createPianoRenderer } from './pianoModelRenderer';
import { startVisiblePianoFrameLoop } from './startVisiblePianoFrameLoop';
import { usePianoModel3DPreview, type PreviewGestures } from './usePianoModel3DPreview';

/**
 * Interactive 3D grand piano model.
 *
 * Renders a simplified grand piano from a front-quarter view using WebGL2.
 * Animates hammers on note-on, key depression, damper lift on sustain/hold,
 * and vibrating strings with amber glow. The lid opens/closes with the
 * lidPosition prop.
 *
 * Uses a flat 2D projection with perspective skew — no matrix library needed.
 */

type PianoModel3DProps = {
    activeNotes: ReadonlyMap<number, number>;
    sustainPedal: number;
    lidPosition: number;
    visible?: boolean;
    onPreviewNote?: (midiNote: number, velocity: number) => (() => void) | undefined;
    onPreviewHoldChange?: (held: boolean) => void;
    className?: string;
};

export const PianoModel3D = ({
    activeNotes,
    sustainPedal,
    lidPosition,
    visible = true,
    onPreviewNote,
    onPreviewHoldChange,
    className,
}: PianoModel3DProps): ReactElement | null => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const gesturesRef = useRef<PreviewGestures>(new Map());
    const previewHoldChangeRef = useRef(onPreviewHoldChange);
    previewHoldChangeRef.current = onPreviewHoldChange;
    const lidRef = useRef(lidPosition);
    lidRef.current = lidPosition;
    // Mirror changing inputs so the visible renderer can read them without restarting.
    const activeNotesRef = useRef(activeNotes);
    activeNotesRef.current = activeNotes;
    const sustainPedalRef = useRef(sustainPedal);
    sustainPedalRef.current = sustainPedal;

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!visible || canvas === null) {
            return undefined;
        }

        const gl = canvas.getContext('webgl2', { alpha: false, antialias: true });
        if (gl === null) {
            return undefined;
        }

        const renderer = createPianoRenderer(gl, canvas, {
            activeNotes: activeNotesRef,
            sustainPedal: sustainPedalRef,
            lidPosition: lidRef,
        });
        if (renderer === null) {
            return undefined;
        }

        const stopRendering = startVisiblePianoFrameLoop(canvas, renderer.render);
        return () => {
            stopRendering();
            renderer.dispose();
        };
    }, [visible]);

    const handlers = usePianoModel3DPreview({
        canvasRef,
        gesturesRef,
        previewHoldChangeRef,
        onPreviewNote,
        visible,
    });

    if (!visible) {
        return null;
    }

    return (
        <>
            <canvas
                ref={canvasRef}
                width={800}
                height={480}
                className={cn('rounded-lg select-none touch-none', className)}
                aria-label="Grand Boule interactive piano"
                onPointerDown={handlers.onPointerDown}
                onPointerUp={handlers.onPointerUp}
                onPointerCancel={handlers.onPointerCancel}
                onPointerLeave={handlers.onPointerLeave}
                onLostPointerCapture={handlers.onLostPointerCapture}
            />
            {/* The canvas itself is opaque to assistive tech; announce the
                currently sounding notes through a polite live region. */}
            <span className="sr-only" role="status" aria-live="polite">
                {describeActiveNotes(activeNotes)}
            </span>
        </>
    );
};
