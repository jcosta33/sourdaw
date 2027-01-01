/**
 * ProofEqCurve — 8-band interactive mastering EQ frequency response.
 *
 * Log frequency axis (20 Hz – 20 kHz), linear dB axis (±18 dB).
 * Drag band dots: horizontal = frequency, vertical = gain for peak/shelf bands.
 * HP/LP (high/low pass) bands have no gain axis — vertical drag is a no-op for
 * them and only frequency moves. Each band draws its true magnitude response
 * (peak, shelf, or rolloff). Band type and M/S mode shown as color coding.
 */
import { type KeyboardEvent as ReactKeyboardEvent, type ReactElement, useEffect, useRef } from 'react';

import { type GestureAuthority } from '#/components/daw/RotaryKnob';
import { useFontRevision } from '#/components/useFontRevision';

import { type ProofPatch, type ProofPatchEdit } from '../../models/ProofPatch';

import { paintProofEqCurve } from './paintProofEqCurve';
import { BAND_TYPE_LABELS, MAX_FREQ, MIN_FREQ, bandDotDb, bandUsesGain, freqToX, gainToY } from './proofEqCurveMath';
import { useProofEqCurveDrag } from './useProofEqCurveDrag';

export {
    EQ_PEAK,
    EQ_LOW_SHELF,
    EQ_HIGH_SHELF,
    EQ_HIGH_PASS,
    EQ_LOW_PASS,
    bandUsesGain,
    eqBandMag,
} from './proofEqCurveMath';

type Props = {
    patch: ProofPatch;
    width: number;
    height: number;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
};

type ProofEqBandHandlesProps = {
    patch: ProofPatch;
    width: number;
    height: number;
    onBandKeyDown: (bandIndex: number, event: ReactKeyboardEvent) => void;
};

function ProofEqBandHandles({ patch, width, height, onBandKeyDown }: ProofEqBandHandlesProps): ReactElement {
    return (
        /* Keyboard-operable band handles layered over the canvas. Unlike
           SliceOverlay (whose markers own their drag logic), the canvas owns
           ALL pointer interaction here — so the handles must be
           pointer-events-none or they would swallow clicks aimed at the band
           dots beneath them. Keyboard focus via tabIndex is unaffected by
           pointer-events; the handles add focus + arrow-key control only. */
        <div className="pointer-events-none absolute inset-0">
            {patch.eqBands.map((band, b) => {
                const usesGain = bandUsesGain(band.type);
                const dotDb = bandDotDb(band);
                const left = freqToX(band.freq, width);
                const top = gainToY(dotDb, height);
                const roundedFreq = Math.round(band.freq);
                const valueText = usesGain ? `${roundedFreq} Hz, ${band.gain} dB` : `${roundedFreq} Hz`;
                return (
                    <div
                        key={b}
                        role="slider"
                        tabIndex={0}
                        aria-label={`EQ band ${b + 1} ${BAND_TYPE_LABELS[band.type] ?? 'peak'}`}
                        aria-valuemin={MIN_FREQ}
                        aria-valuemax={MAX_FREQ}
                        aria-valuenow={roundedFreq}
                        aria-valuetext={valueText}
                        className="pointer-events-none absolute rounded-full focus:outline focus:outline-1 focus:outline-ring"
                        style={{
                            left: `calc(${(left / width) * 100}% - 7px)`,
                            top: top - 7,
                            width: 14,
                            height: 14,
                        }}
                        onKeyDown={(e) => onBandKeyDown(b, e)}
                    />
                );
            })}
        </div>
    );
}

export const ProofEqCurve = ({
    patch,
    width,
    height,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: Props): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const fontRevision = useFontRevision();
    const drag = useProofEqCurveDrag({
        patch,
        width,
        height,
        gestureOwner,
        gestureAuthority,
        onPatchChange,
        canvasRef,
    });

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }

        const dpr = window.devicePixelRatio || 1;
        canvas.width = width * dpr;
        canvas.height = height * dpr;
        ctx.scale(dpr, dpr);
        paintProofEqCurve(ctx, patch, width, height);
    }, [patch, width, height, fontRevision]);

    return (
        <div style={{ position: 'relative', width, maxWidth: '100%', height }}>
            <canvas
                ref={canvasRef}
                style={{ width: '100%', height, cursor: 'crosshair' }}
                className="rounded border border-border/20"
                onPointerDown={drag.handlePointerDown}
                onPointerMove={drag.handlePointerMove}
                onPointerUp={drag.handlePointerUp}
                onPointerCancel={drag.handlePointerUp}
                onLostPointerCapture={drag.handlePointerUp}
                onBlur={drag.handleFocusLoss}
                aria-label="8-band parametric EQ frequency response"
            />
            <ProofEqBandHandles patch={patch} width={width} height={height} onBandKeyDown={drag.handleBandKeyDown} />
        </div>
    );
};
