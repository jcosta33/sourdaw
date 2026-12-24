import { type ReactElement } from 'react';

import { getAudioSampleRate } from '#/modules/AudioEngine/useCases';
import { cn } from '#/utils/Styles/cn';

import { formatCorrelation, formatLatency, formatLevel } from '../helpers/formatGlutenValue';
import { useGlutenMeters } from '../hooks/useGlutenMeters';

/** The meter counts latency in samples of the running engine. No samples take no time at any rate. */
function latencyReading(samples: number): string {
    if (samples === 0) {
        return '0.0 ms';
    }
    return formatLatency(samples, getAudioSampleRate());
}

/** A name beside its value. A value that runs with the meters takes a fixed width, so it moves nothing. */
const Readout = ({
    name,
    value,
    valueClassName,
}: {
    name: string;
    value: string;
    valueClassName?: string;
}): ReactElement => (
    <div className="flex min-w-0 items-center gap-2 whitespace-nowrap">
        <span className="text-[11px] text-text-tertiary">{name}</span>
        <span className={cn('font-mono text-xs tabular-nums text-text-primary', valueClassName)}>{value}</span>
    </div>
);

/**
 * The running readings at the foot of the workspace. A high window keeps them at its bottom edge while the
 * content scrolls behind them; in a low one they come after the content. The strip listens to the meters
 * itself, so a tick redraws it and not the panel around it.
 */
export const GlutenReadoutStrip = ({ deviceId }: { deviceId: string }): ReactElement => {
    const { inputDb, outputDb, grDb, crest, phaseCorr, latency } = useGlutenMeters(deviceId);

    return (
        <div
            role="group"
            aria-label="Meter readings"
            className="bottom-0 z-10 mt-auto shrink-0 bg-surface-base [@container_device-window_(height>=400px)]:sticky"
        >
            <div aria-hidden="true" className="daw-groove-x h-0.5" />
            <div className="device-window-content grid auto-rows-[20px] grid-cols-2 items-center gap-x-3 gap-y-1 py-2.5 @[24rem]:grid-cols-3 @[43rem]:flex @[43rem]:h-10 @[43rem]:justify-between">
                <Readout name="Input" value={formatLevel(inputDb)} valueClassName="w-[8ch]" />
                <Readout name="Output" value={formatLevel(outputDb)} valueClassName="w-[8ch]" />
                <Readout name="Grab" value={`${Math.abs(grDb).toFixed(1)} dB`} valueClassName="w-[7ch]" />
                <Readout name="Crest" value={`${crest.toFixed(1)} dB`} valueClassName="w-[7ch]" />
                <Readout name="Phase" value={formatCorrelation(phaseCorr)} valueClassName="w-[5ch]" />
                <Readout name="Latency" value={latencyReading(latency)} />
            </div>
        </div>
    );
};
