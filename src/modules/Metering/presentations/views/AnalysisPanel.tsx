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
    fixedDisplay?: boolean;
    children: (box: MeasuredBox) => ReactNode;
};

const AnalysisTile = ({ title, detail, size, fixedDisplay, children }: AnalysisTileProps): ReactElement => (
    <DawAnalysisCard title={title} detail={detail} size={size} fixedDisplay={fixedDisplay}>
        <Measured>{children}</Measured>
    </DawAnalysisCard>
);

/* ── Panel ───────────────────────────────────────────── */
export const AnalysisPanel = (): ReactElement => {
    return (
        <DawPanelSurface>
            <ScrollArea className="flex-1">
                <Row wrap align="start" gap={2} className="p-2">
                    <AnalysisTile title="Spectrum Analyzer" detail="Level by frequency" size="wide">
                        {({ width, height }) => <SpectrumAnalyzer width={width} height={height} />}
                    </AnalysisTile>

                    <AnalysisTile title="Oscilloscope" detail="Current waveform" size="wide">
                        {({ width, height }) => <Oscilloscope width={width} height={height} />}
                    </AnalysisTile>

                    <AnalysisTile title="Spectrogram" detail="Frequency over time" size="wide">
                        {({ width, height }) => <Spectrogram width={width} height={height} />}
                    </AnalysisTile>

                    <AnalysisTile title="Wavetable 3D" detail="Wavetable frames" size="wide">
                        {({ width, height }) => <Wavetable3D width={width} height={height} />}
                    </AnalysisTile>

                    <AnalysisTile title="Goniometer" detail="Stereo image" size="square">
                        {({ width, height }) => {
                            const state = Math.min(width, height);
                            return <Goniometer size={state} />;
                        }}
                    </AnalysisTile>

                    <AnalysisTile title="Spatial Panner" detail="Position in space" size="square" fixedDisplay>
                        {({ width, height }) => {
                            const state = Math.min(width, height);
                            return <SpatialPanner size={state} />;
                        }}
                    </AnalysisTile>

                    <AnalysisTile
                        title="LUFS"
                        detail="Momentary, short-term, and integrated loudness."
                        size="wide"
                        fixedDisplay
                    >
                        {({ width, height }) => (
                            <LUFSMeter readout="beside" width={Math.min(width, 60)} height={height} />
                        )}
                    </AnalysisTile>

                    <AnalysisTile title="Phase Correlation" detail="Mono compatibility" size="full">
                        {({ width, height }) => <PhaseCorrelationDisplay width={width} height={height} />}
                    </AnalysisTile>
                </Row>
            </ScrollArea>
        </DawPanelSurface>
    );
};
