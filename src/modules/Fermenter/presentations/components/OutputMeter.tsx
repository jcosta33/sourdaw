/**
 * Stereo output level meter for Fermenter.
 * Renders L/R peak levels as two level bars, left above right.
 */
import { type ReactElement } from 'react';

import { DawMeterBar } from '#/components/daw/DawMeterBar';
import { Stack } from '#/components/layout';
import { clamp } from '#/utils/Math/clamp';

import { useFermenterPeaks } from '../hooks/useFermenterTelemetry';

const MIN_DB = -60;
const MAX_DB = 6;

type OutputMeterProps = {
    deviceId: string;
};

function peakToDb(peak: number): number {
    if (peak < 0.0001) {
        return MIN_DB;
    }
    return 20 * Math.log10(peak);
}

function fillClassNameFor(fraction: number): string | undefined {
    if (fraction > 0.9) {
        return 'bg-meter-clip';
    }
    if (fraction > 0.7) {
        return 'bg-meter-hot';
    }
    return undefined;
}

function levelText(db: number): string {
    if (db <= MIN_DB) {
        return 'Silent';
    }
    return `${db.toFixed(1)} dB`;
}

function OutputLevelBar({ label, peak }: { label: string; peak: number }): ReactElement {
    const db = clamp(peakToDb(peak), MIN_DB, MAX_DB);
    const fraction = (db - MIN_DB) / (MAX_DB - MIN_DB);

    return (
        <DawMeterBar
            size="sm"
            role="meter"
            aria-label={label}
            aria-valuemin={MIN_DB}
            aria-valuemax={MAX_DB}
            aria-valuenow={Math.round(db * 10) / 10}
            aria-valuetext={levelText(db)}
            value={fraction * 100}
            fillClassName={fillClassNameFor(fraction)}
        />
    );
}

export const OutputMeter = ({ deviceId }: OutputMeterProps): ReactElement => {
    const { peakL, peakR } = useFermenterPeaks(deviceId);

    return (
        <Stack gap={0.5} className="w-16">
            <OutputLevelBar label="Left output level" peak={peakL} />
            <OutputLevelBar label="Right output level" peak={peakR} />
        </Stack>
    );
};
