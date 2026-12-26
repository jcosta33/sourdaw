/**
 * The Spectrum tab's waveform: the last 20 ms of the instrument's output, standing still on a held note.
 */
import { type ReactElement, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';
import { resolveToken } from '#/utils/UI/resolveToken';

import { WAVEFORM_SPAN_SECONDS, waveformWindow } from '../../models/FermenterWaveformWindow';
import { useElementVisible } from '../hooks/useElementVisible';
import { type PictureSurface, useTapPicture } from '../hooks/useTapPicture';
import { FORCED_COLORS_QUERY } from '../hooks/watchCanvasSurroundings';
import { drawWaveform, type WaveformPicture } from '../renderers/drawWaveform';

function readColors(): Pick<WaveformPicture, 'stroke' | 'zero'> {
    if (window.matchMedia(FORCED_COLORS_QUERY).matches) {
        return { stroke: 'CanvasText', zero: 'GrayText' };
    }
    return {
        stroke: resolveToken('--color-device-fermenter', 'CanvasText'),
        zero: resolveToken('--color-screen-reference', 'GrayText'),
    };
}

function sampleReader(analyser: AnalyserNode): () => Float32Array | null {
    const samples = new Float32Array(analyser.fftSize);
    return () => {
        analyser.getFloatTimeDomainData(samples);
        return waveformWindow(samples, analyser.context.sampleRate);
    };
}

function drawSamples({ context, ...size }: PictureSurface, samples: Float32Array | null): void {
    drawWaveform(context, { ...size, samples, ...readColors() });
}

type OutputWaveformProps = {
    /** The analyser on the instrument's output, or null while there is none. */
    analyser: AnalyserNode | null;
    engineAvailable: boolean;
};

export const OutputWaveform = ({ analyser, engineAvailable }: OutputWaveformProps): ReactElement => {
    const wellRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const visible = useElementVisible(wellRef);
    const sounding = useTapPicture({
        canvasRef,
        analyser,
        visible,
        reader: sampleReader,
        draw: drawSamples,
        setting: null,
    });

    let name = sounding ? 'Output waveform' : 'Output waveform, no sound';
    if (!engineAvailable) {
        name = 'Output waveform unavailable, no audio engine';
    }

    return (
        <div
            ref={wellRef}
            data-waveform-display
            className={cn(
                'daw-screen relative min-h-[96px] flex-1 shrink-0 overflow-clip rounded-[3px]',
                FORCED_EDGE_CLASS_NAME
            )}
        >
            <canvas ref={canvasRef} role="img" aria-label={name} className="absolute inset-0 size-full" />
            <span
                aria-hidden="true"
                className="pointer-events-none absolute right-3 bottom-[5px] text-[11px] leading-[14px] whitespace-nowrap text-screen-label"
            >
                {WAVEFORM_SPAN_SECONDS * 1000} ms
            </span>
        </div>
    );
};
