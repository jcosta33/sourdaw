import { type ReactElement } from 'react';

import { DawPluginMetricTile } from '#/components/daw/DawPluginMetricTile';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';

import { useGlutenMeters } from '../hooks/useGlutenMeters';

import { GrHistory } from './GrHistory';
import { GrMeter } from './GrMeter';

// Each part here listens to the meters itself, so a meter tick redraws it and not the panel around it.

function formatPhaseCorrelation(phaseCorr: number): string {
    if (phaseCorr > 0.99) {
        return 'Mono';
    }
    if (phaseCorr < -0.99) {
        return 'OOP';
    }
    return phaseCorr.toFixed(2);
}

export const GlutenSignalTiles = ({ deviceId }: { deviceId: string }): ReactElement => {
    const { grDb, crest, phaseCorr, latency } = useGlutenMeters(deviceId);

    return (
        <>
            <DawPluginMetricTile
                compact
                className="gluten-window"
                label="Grab"
                value={`${Math.abs(grDb).toFixed(1)} dB`}
                detail="Current gain reduction"
            />
            <DawPluginMetricTile
                compact
                className="gluten-window"
                label="Crest"
                value={`${crest.toFixed(1)} dB`}
                detail="Transient spread"
            />
            <DawPluginMetricTile
                compact
                className="gluten-window"
                label="Phase"
                value={formatPhaseCorrelation(phaseCorr)}
                detail="Stereo correlation"
            />
            <DawPluginMetricTile
                compact
                className="gluten-window"
                label="Latency"
                value={`${latency} smp`}
                detail="Lookahead cost"
            />
        </>
    );
};

export const GlutenLevelRows = ({ deviceId }: { deviceId: string }): ReactElement => {
    const { inputDb, outputDb } = useGlutenMeters(deviceId);

    return (
        <>
            <DawReadoutRow
                label="Input"
                value={`${inputDb.toFixed(1)} dB`}
                valueClassName="wrap-anywhere text-foreground/85"
            />
            <DawReadoutRow
                label="Output"
                value={`${outputDb.toFixed(1)} dB`}
                valueClassName="wrap-anywhere text-foreground/85"
            />
        </>
    );
};

export const GlutenReductionHistory = ({
    deviceId,
    accentColor,
}: {
    deviceId: string;
    accentColor: string;
}): ReactElement => {
    const { grDb } = useGlutenMeters(deviceId);

    return <GrHistory grDb={grDb} width={420} height={34} accentColor={accentColor} />;
};

export const GlutenReductionMeter = ({
    deviceId,
    accentColor,
    label,
}: {
    deviceId: string;
    accentColor: string;
    label: string;
}): ReactElement => {
    const { grDb } = useGlutenMeters(deviceId);

    return <GrMeter grDb={grDb} width={54} height={192} fillHeight accentColor={accentColor} label={label} />;
};
