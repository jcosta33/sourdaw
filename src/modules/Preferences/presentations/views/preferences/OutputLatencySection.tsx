import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { AUDIO_LATENCY_PROFILE_OPTIONS } from '../../../models/Preferences';
import { useOutputFigures } from '../../hooks/useOutputFigures';

type FactProps = { label: string; value: string | null };

/** One labelled value. The label comes first in the document and is drawn under the value. */
const Fact = ({ label, value }: FactProps): ReactElement | null => {
    if (value === null) {
        return null;
    }
    return (
        <dl className="flex flex-col-reverse whitespace-nowrap">
            <dt className="text-caption leading-[15px] text-screen-label">{label}</dt>
            <dd className="text-sm leading-[19px] text-screen-lit">{value}</dd>
        </dl>
    );
};

const TotalLatency = ({ latencyMs }: { latencyMs: number | null }): ReactElement | null => {
    if (latencyMs === null) {
        return null;
    }
    const figure = latencyMs.toFixed(1);
    return (
        <dl className="flex min-w-28 flex-col-reverse whitespace-nowrap">
            <dt className="text-caption leading-[15px] text-screen-label">Output latency</dt>
            <dd className="text-[28px] leading-8 font-(weight:--weight-large) text-screen-lit">
                {figure}
                <span className="ml-1 text-sm font-normal">ms</span>
            </dd>
        </dl>
    );
};

const formatMs = (ms: number | null): string | null => {
    if (ms === null) {
        return null;
    }
    return `${ms.toFixed(1)} ms`;
};

const formatKhz = (hz: number | null): string | null => {
    if (hz === null) {
        return null;
    }
    return `${String(hz / 1000)} kHz`;
};

const describeBufferLabel = (samples: number | null): string => {
    if (samples === null) {
        return 'Buffer';
    }
    return `Buffer, ${String(samples)} samples`;
};

const describeProfile = (profile: string | null): string | null => {
    const option = AUDIO_LATENCY_PROFILE_OPTIONS.find(({ value }) => value === profile);
    return option?.label ?? null;
};

const BAR_CLASS_NAME =
    'h-2 bg-[repeating-linear-gradient(90deg,var(--color-screen-lit)_0_2px,transparent_2px_4px)] forced-colors:bg-none';

type LatencyPathProps = { bufferMs: number | null; bufferSamples: number | null; deviceMs: number | null };

/** The two stretches of the output path. The bar is drawn only when both are reported, so that it can be to scale. */
const LatencyPath = ({ bufferMs, bufferSamples, deviceMs }: LatencyPathProps): ReactElement => {
    const buffer = <Fact label={describeBufferLabel(bufferSamples)} value={formatMs(bufferMs)} />;
    const device = <Fact label="Device" value={formatMs(deviceMs)} />;

    if (bufferMs === null || deviceMs === null) {
        return (
            <>
                {buffer}
                {device}
            </>
        );
    }

    const columns = `minmax(max-content, ${String(bufferMs)}fr) minmax(max-content, ${String(deviceMs)}fr)`;
    return (
        <div className="grid flex-[1_1_220px] gap-x-4 gap-y-[9px]" style={{ gridTemplateColumns: columns }}>
            <span aria-hidden="true" className={cn(BAR_CLASS_NAME, 'forced-colors:bg-[Highlight]')} />
            <span aria-hidden="true" className={cn(BAR_CLASS_NAME, 'opacity-60 forced-colors:bg-[CanvasText]')} />
            {buffer}
            {device}
        </div>
    );
};

/** What the audible engine reports about its output. A figure it does not report has no place here. */
export const OutputLatencySection = (): ReactElement | null => {
    const { outputLatencyMs, bufferMs, bufferSamples, deviceMs, sampleRateHz, latencyProfile } = useOutputFigures();
    const profile = describeProfile(latencyProfile);

    const figures = [outputLatencyMs, bufferMs, deviceMs, sampleRateHz, profile];
    if (figures.every((figure) => figure === null)) {
        return null;
    }

    return (
        <div
            role="group"
            aria-label="Reported by the audio engine"
            className="mb-2 flex min-h-[100px] flex-wrap items-end gap-x-[clamp(20px,2.6vw,36px)] gap-y-3 rounded-sm px-5 py-[19px] daw-screen"
        >
            <TotalLatency latencyMs={outputLatencyMs} />
            <LatencyPath bufferMs={bufferMs} bufferSamples={bufferSamples} deviceMs={deviceMs} />
            <Fact label="Sample rate" value={formatKhz(sampleRateHz)} />
            <Fact label="Running profile" value={profile} />
        </div>
    );
};
