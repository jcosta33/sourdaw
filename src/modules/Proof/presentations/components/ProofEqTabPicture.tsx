import { type KeyboardEvent as ReactKeyboardEvent, type ReactElement, useEffect, useRef, useState } from 'react';

import { type GestureAuthority } from '#/components/daw/RotaryKnob';
import { useFontRevision } from '#/components/useFontRevision';

import { type ProofPatch, type ProofPatchEdit } from '../../models/ProofPatch';
import {
    EQ_BAND_NAMES,
    EQ_MAX_FREQ,
    EQ_MIN_FREQ,
    EQ_TYPE_LABELS,
    computeEqScaleRange,
    eqBandHandleDb,
    eqBandUsesGain,
    eqFreqToX,
    eqGainToY,
    formatEqGain,
} from '../helpers/proofEqResponseMath';

import { paintProofEqTabPicture } from './paintProofEqTabPicture';
import { useProofEqTabDrag } from './useProofEqTabDrag';

export type ProofEqTabPictureProps = {
    patch: ProofPatch;
    selectedBandIndex: number;
    width: number;
    height: number;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
    onSelectBand: (bandIndex: number) => void;
};

type BandHandlesOverlayProps = {
    patch: ProofPatch;
    width: number;
    height: number;
    fullRange: number;
    onBandKeyDown: (bandIndex: number, event: ReactKeyboardEvent) => void;
};

const BandHandlesOverlay = ({
    patch,
    width,
    height,
    fullRange,
    onBandKeyDown,
}: BandHandlesOverlayProps): ReactElement => (
    <div className="pointer-events-none absolute inset-0">
        {patch.eqBands.map((band, bandIndex) => {
            const name = EQ_BAND_NAMES[bandIndex] ?? `Band ${bandIndex + 1}`;
            const typeLabel = EQ_TYPE_LABELS[band.type]?.toLowerCase() ?? 'peak';
            const usesGain = eqBandUsesGain(band.type);
            const left = eqFreqToX(band.freq, width);
            const top = eqGainToY(eqBandHandleDb(band), height, fullRange);
            const roundedFreq = Math.round(band.freq);
            const gainText = formatEqGain(band.gain, true);
            const valueText = usesGain ? `${roundedFreq} Hz, ${gainText} dB` : `${roundedFreq} Hz`;
            const handleClassName =
                'pointer-events-none absolute rounded-full focus:outline focus:outline-1 focus:outline-ring';

            return (
                <div
                    key={name}
                    role="slider"
                    tabIndex={0}
                    aria-label={`EQ band ${bandIndex + 1} ${typeLabel}`}
                    aria-valuemin={EQ_MIN_FREQ}
                    aria-valuemax={EQ_MAX_FREQ}
                    aria-valuenow={roundedFreq}
                    aria-valuetext={valueText}
                    className={handleClassName}
                    style={{
                        left: `calc(${(left / width) * 100}% - 10px)`,
                        top: top - 10,
                        width: 20,
                        height: 20,
                    }}
                    onKeyDown={(event) => onBandKeyDown(bandIndex, event)}
                />
            );
        })}
    </div>
);

function useThemeRevision(): number {
    const [themeRevision, setThemeRevision] = useState(0);

    useEffect(() => {
        if (typeof MutationObserver === 'undefined') {
            return undefined;
        }
        const observer = new MutationObserver(() => {
            setThemeRevision((rev) => rev + 1);
        });
        observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class'],
        });
        return () => {
            observer.disconnect();
        };
    }, []);

    return themeRevision;
}

/** Interactive 8-band EQ response canvas with Mid/Side curves, handle drag, and scale lock. */
export const ProofEqTabPicture = ({
    patch,
    selectedBandIndex,
    width,
    height,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
    onSelectBand,
}: ProofEqTabPictureProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const fontRevision = useFontRevision();
    const themeRevision = useThemeRevision();
    const scaleRange = computeEqScaleRange(patch.eqBands);

    const { handlers, activeScale } = useProofEqTabDrag({
        patch,
        width,
        height,
        scaleRange,
        gestureOwner,
        gestureAuthority,
        onPatchChange,
        onSelectBand,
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

        paintProofEqTabPicture({
            ctx,
            canvas,
            patch,
            selectedBandIndex,
            scaleRange: activeScale,
            width,
            height,
        });
    }, [patch, selectedBandIndex, activeScale, width, height, fontRevision, themeRevision]);

    return (
        <section className="proof-eq-screen" aria-label="Equaliser response" style={{ height }}>
            <canvas
                ref={canvasRef}
                className="block size-full cursor-crosshair"
                aria-label="8-band parametric EQ frequency response"
                onPointerDown={handlers.handlePointerDown}
                onPointerMove={handlers.handlePointerMove}
                onPointerUp={handlers.handlePointerUp}
                onPointerCancel={handlers.handlePointerUp}
                onLostPointerCapture={handlers.handlePointerUp}
                onBlur={handlers.handleFocusLoss}
            />
            <BandHandlesOverlay
                patch={patch}
                width={width}
                height={height}
                fullRange={activeScale.full}
                onBandKeyDown={handlers.handleBandKeyDown}
            />
        </section>
    );
};
