/**
 * The Spectrum tab's picture: the level of each frequency in the latest piece of the instrument's output, in
 * dB relative to full scale.
 */
import { type ReactElement, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { spectrumAxis, spectrumAxisShare, SPECTRUM_FLOOR_DB } from '../../models/FermenterSpectrum';
import { useElementVisible } from '../hooks/useElementVisible';
import { useSpectrumPicture } from '../hooks/useSpectrumPicture';
import { SPECTRUM_FREQUENCY_MARKS, SPECTRUM_LEVEL_MARKS, SPECTRUM_PLOT } from '../renderers/drawSpectrum';

type SpectrumAnalyzerProps = {
    deviceId: string;
    /** The rate the output's samples were taken at. */
    sampleRate: number;
};

const LABEL_CLASS_NAME = 'pointer-events-none absolute text-[11px] leading-[14px] whitespace-nowrap text-screen-label';

export const SpectrumAnalyzer = ({ deviceId, sampleRate }: SpectrumAnalyzerProps): ReactElement => {
    const wellRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const visible = useElementVisible(wellRef);
    const sounding = useSpectrumPicture({ canvasRef, deviceId, sampleRate, visible });
    const axis = spectrumAxis(sampleRate);
    const shownFrequencies = SPECTRUM_FREQUENCY_MARKS.filter(
        ([, frequency]) => frequency >= axis.lowestHz && frequency <= axis.highestHz
    );

    return (
        <div
            ref={wellRef}
            data-spectrum-display
            className={cn(
                'daw-screen relative min-h-[200px] flex-1 shrink-0 overflow-clip rounded-[3px]',
                FORCED_EDGE_CLASS_NAME
            )}
        >
            <canvas
                ref={canvasRef}
                role="img"
                aria-label={sounding ? 'Spectrum analyzer' : 'Spectrum, no sound'}
                className="absolute inset-0 size-full"
            />
            {SPECTRUM_LEVEL_MARKS.map((level) => (
                <span
                    key={level}
                    className={cn(LABEL_CLASS_NAME, 'left-1.5 -translate-y-1/2')}
                    style={{
                        top: `calc(${SPECTRUM_PLOT.top}px + (100% - ${SPECTRUM_PLOT.top + SPECTRUM_PLOT.foot}px) * ${level / SPECTRUM_FLOOR_DB})`,
                    }}
                >
                    {level} dB
                </span>
            ))}
            {shownFrequencies.map(([label, frequency]) => (
                <span
                    key={label}
                    className={cn(LABEL_CLASS_NAME, 'bottom-[5px] -translate-x-1/2')}
                    style={{
                        left: `calc(${SPECTRUM_PLOT.left}px + (100% - ${SPECTRUM_PLOT.left}px) * ${spectrumAxisShare(frequency, axis)})`,
                    }}
                >
                    {label}
                </span>
            ))}
        </div>
    );
};
