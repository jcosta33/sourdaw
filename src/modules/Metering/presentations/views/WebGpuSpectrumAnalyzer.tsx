import { type ReactElement, useRef, useEffect, useState } from 'react';

import { DawMeterFrame } from '#/components/daw/DawMeterFrame';
import {
    getMasterSpectrumAnalyser,
    getTrackSpectrumAnalyser,
    getAudioSampleRate,
} from '#/modules/AudioEngine/useCases';

import { createWebGpuSpectrumRenderer, type SpectrumRenderer } from '../renderers/createWebGpuSpectrumRenderer';

type WebGpuSpectrumAnalyzerProps = {
    trackId?: string;
    width?: number;
    height?: number;
    showHeatmap?: boolean;
};

export const WebGpuSpectrumAnalyzer = ({
    trackId,
    width = 300,
    height = 120,
    showHeatmap = false,
}: WebGpuSpectrumAnalyzerProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const rendererRef = useRef<SpectrumRenderer | null>(null);
    const [canvasGeneration, setCanvasGeneration] = useState(0);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }

        let disposed = false;
        let analyser = getMasterSpectrumAnalyser();
        if (trackId) {
            analyser = getTrackSpectrumAnalyser(trackId) ?? analyser;
        }
        const numBins = analyser.frequencyBinCount;
        const sampleRate = getAudioSampleRate();

        async function init() {
            const renderer = await createWebGpuSpectrumRenderer(canvas!, numBins, sampleRate, {
                onDeviceLost: () => {
                    if (!disposed) {
                        setCanvasGeneration((generation) => generation + 1);
                    }
                },
            });
            if (disposed) {
                renderer?.dispose();
                return;
            }
            rendererRef.current = renderer;
            renderer?.resize(width, height);
        }

        void init();

        let rafId = 0;
        const freqData = new Float32Array(numBins);

        const draw = () => {
            if (rendererRef.current) {
                // Re-read per frame: native playback switches the master source without remounting.
                let frameAnalyser = getMasterSpectrumAnalyser();
                if (trackId) {
                    frameAnalyser = getTrackSpectrumAnalyser(trackId) ?? frameAnalyser;
                }
                // Both master spectrum analysers share fftSize 4096 (2048 bins), so freqData stays valid.
                frameAnalyser.getFloatFrequencyData(freqData);
                rendererRef.current.render(freqData, showHeatmap);
            }
            rafId = requestAnimationFrame(draw);
        };

        draw();

        return () => {
            disposed = true;
            cancelAnimationFrame(rafId);
            rendererRef.current?.dispose();
            rendererRef.current = null;
        };
    }, [trackId, width, height, showHeatmap, canvasGeneration]);

    return (
        <DawMeterFrame>
            <canvas
                key={canvasGeneration}
                ref={canvasRef}
                className="block"
                aria-label="WebGPU Spectrum analyzer"
                role="img"
            />
        </DawMeterFrame>
    );
};
