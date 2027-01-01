import { type ReactElement, type ReactNode, useEffect, useRef, useState } from 'react';

import { DawAnalysisCard, DawAnalysisRecess } from '#/components/daw/DawAnalysisCard';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Row } from '#/components/layout';
import { ScrollArea } from '#/components/ui/scroll-area';
import { cn } from '#/utils/Styles/cn';

import { Goniometer } from './Goniometer';
import { LUFSMeter } from './LUFSMeter';
import { Oscilloscope } from './Oscilloscope';
import { PhaseCorrelationDisplay } from './PhaseCorrelationDisplay';
import { Spectrogram } from './Spectrogram';
import { SpectrumAnalyzer } from './SpectrumAnalyzer';

type MeasuredBox = { width: number; height: number };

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

export const AnalysisPanel = (): ReactElement => (
    <DawPanelSurface>
        <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:h-full">
            <div className="@container/analysis h-full w-full">
                <div
                    className={cn(
                        'grid min-h-full w-full grid-cols-6 auto-rows-[minmax(168px,1fr)]',
                        '@[900px]/analysis:h-full @[900px]/analysis:min-h-[160px]',
                        '@[900px]/analysis:grid-cols-[minmax(0,1.25fr)_minmax(0,1.05fr)_minmax(0,1.05fr)_minmax(148px,0.85fr)_minmax(172px,0.95fr)]',
                        '@[900px]/analysis:grid-rows-1'
                    )}
                >
                    <DawAnalysisCard title="Spectrum" className="col-span-2 @[900px]/analysis:col-span-1">
                        <Measured>{({ width, height }) => <SpectrumAnalyzer width={width} height={height} />}</Measured>
                    </DawAnalysisCard>

                    <DawAnalysisCard
                        title="Oscilloscope"
                        className="col-span-2 border-l border-border-soft @[900px]/analysis:col-span-1"
                    >
                        <Measured>{({ width, height }) => <Oscilloscope width={width} height={height} />}</Measured>
                    </DawAnalysisCard>

                    <DawAnalysisCard
                        title="Spectrogram"
                        className="col-span-2 border-l border-border-soft @[900px]/analysis:col-span-1"
                    >
                        <Measured>{({ width, height }) => <Spectrogram width={width} height={height} />}</Measured>
                    </DawAnalysisCard>

                    <DawAnalysisCard
                        title="Stereo"
                        recessed={false}
                        className="col-span-3 border-t border-border-soft @[900px]/analysis:col-span-1 @[900px]/analysis:border-t-0 @[900px]/analysis:border-l"
                    >
                        <DawAnalysisRecess className="flex-1">
                            <Measured>{({ width, height }) => <Goniometer size={Math.min(width, height)} />}</Measured>
                        </DawAnalysisRecess>
                        <DawAnalysisRecess className="h-7 shrink-0">
                            <Measured>
                                {({ width, height }) => <PhaseCorrelationDisplay width={width} height={height} />}
                            </Measured>
                        </DawAnalysisRecess>
                    </DawAnalysisCard>

                    <DawAnalysisCard
                        title="LUFS"
                        className="col-span-3 border-t border-l border-border-soft @[900px]/analysis:col-span-1 @[900px]/analysis:border-t-0"
                    >
                        <Measured>
                            {({ width, height }) => (
                                <LUFSMeter readout="beside" width={Math.min(width, 60)} height={height} />
                            )}
                        </Measured>
                    </DawAnalysisCard>
                </div>
            </div>
        </ScrollArea>
    </DawPanelSurface>
);
