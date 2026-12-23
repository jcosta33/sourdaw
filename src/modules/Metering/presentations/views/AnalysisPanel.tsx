import { type ReactElement, type ReactNode, useRef, useState, useEffect } from 'react';

import { DawAnalysisCard, type DawAnalysisCardSize } from '#/components/daw/DawAnalysisCard';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Row } from '#/components/layout';
import { ScrollArea } from '#/components/ui/scroll-area';

import { Goniometer } from './Goniometer';
import { LUFSMeter } from './LUFSMeter';
import { Oscilloscope } from './Oscilloscope';
import { PhaseCorrelationDisplay } from './PhaseCorrelationDisplay';
import { SpatialPanner } from './SpatialPanner';
import { Spectrogram } from './Spectrogram';
import { SpectrumAnalyzer } from './SpectrumAnalyzer';
import { Wavetable3D } from './Wavetable3D';

type MeasuredBox = { width: number; height: number };

/* ── Measured container ─────────────────────────────── */
type MeasuredProps = {
    children: (size: MeasuredBox) => ReactNode;
};

/** Measures its own pixel dimensions and passes them to a render-prop child.
 *  Uses absolute positioning so the canvas child cannot influence container size. */
const Measured = ({ children }: MeasuredProps): ReactElement => {
    const ref = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState({ width: 0, height: 0 });

    useEffect(() => {
        const el = ref.current;
        if (!el) {
            return undefined;
        }
        const ro = new ResizeObserver(([entry]) => {
            if (entry) {
                const { width, height } = entry.contentRect;
                const w = Math.floor(width);
                const h = Math.floor(height);
                setSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
            }
        });
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    return (
        <div ref={ref} className="relative h-full w-full">
            <Row justify="center" className="absolute inset-0 overflow-hidden">
                {size.width > 0 && size.height > 0 ? children(size) : null}
            </Row>
        </div>
    );
};

/* ── Tile: a card whose body is measured ─────────────── */
type AnalysisTileProps = {
    title: string;
    detail?: string;
    size: DawAnalysisCardSize;
    children: (box: MeasuredBox) => ReactNode;
};

const AnalysisTile = ({ title, detail, size, children }: AnalysisTileProps): ReactElement => (
    <DawAnalysisCard title={title} detail={detail} size={size}>
        <Measured>{children}</Measured>
    </DawAnalysisCard>
);

/* ── Panel ───────────────────────────────────────────── */
export const AnalysisPanel = (): ReactElement => {
    return (
        <DawPanelSurface>
            <ScrollArea className="flex-1">
                <div className="grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] auto-rows-[152px] gap-2 p-2">
                    <AnalysisTile
                        title="Spectrum Analyzer"
                        detail="FFT spectrum in a shared analyzer shell."
                        size="wide"
                    >
                        {({ width, height }) => <SpectrumAnalyzer width={width} height={height} />}
                    </AnalysisTile>

                    <AnalysisTile
                        title="Oscilloscope"
                        detail="Waveform trace with the same inset meter frame."
                        size="wide"
                    >
                        {({ width, height }) => <Oscilloscope width={width} height={height} />}
                    </AnalysisTile>

                    <AnalysisTile
                        title="Spectrogram"
                        detail="Time-based energy map in the shared analysis shell."
                        size="wide"
                    >
                        {({ width, height }) => <Spectrogram width={width} height={height} />}
                    </AnalysisTile>

                    <AnalysisTile title="Wavetable 3D" size="wide">
                        {({ width, height }) => <Wavetable3D width={width} height={height} />}
                    </AnalysisTile>

                    <AnalysisTile title="Goniometer" detail="Stereo image scatter plot." size="square">
                        {({ width, height }) => {
                            const state = Math.min(width, height);
                            return <Goniometer size={state} />;
                        }}
                    </AnalysisTile>

                    <AnalysisTile title="Spatial Panner" size="square">
                        {({ width, height }) => {
                            const state = Math.min(width, height);
                            return <SpatialPanner size={state} />;
                        }}
                    </AnalysisTile>

                    <AnalysisTile title="LUFS" detail="Momentary, short-term, and integrated loudness." size="square">
                        {({ width, height }) => <LUFSMeter width={Math.min(width, 60)} height={height} />}
                    </AnalysisTile>

                    <AnalysisTile title="Phase Correlation" detail="Mono compatibility from -1 to +1." size="full">
                        {({ width, height }) => <PhaseCorrelationDisplay width={width} height={height} />}
                    </AnalysisTile>
                </div>
            </ScrollArea>
        </DawPanelSurface>
    );
};
