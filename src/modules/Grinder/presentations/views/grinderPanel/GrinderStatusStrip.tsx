import { type ReactElement } from 'react';

import { toDbPercent } from './grinderPanelModel';
import { GrinderTelemetryMeter } from './GrinderPanelPrimitives';

export function GrinderStatusStrip({ deviceId }: { deviceId: string }): ReactElement {
    return (
        <div className="grid gap-2 grid-cols-[repeat(auto-fit,minmax(min(100%,4.5rem),1fr))]">
            <GrinderTelemetryMeter
                deviceId={deviceId}
                label="Input"
                telemetryKey="inputDb"
                accent="var(--color-accent-cyan)"
                transform={toDbPercent}
            />
            <GrinderTelemetryMeter
                deviceId={deviceId}
                label="Pre"
                telemetryKey="preampDb"
                accent="var(--color-accent-amber)"
                transform={toDbPercent}
            />
            <GrinderTelemetryMeter
                deviceId={deviceId}
                label="Power"
                telemetryKey="powerAmpDb"
                accent="var(--color-accent-peach)"
                transform={toDbPercent}
            />
            <GrinderTelemetryMeter
                deviceId={deviceId}
                label="Out"
                telemetryKey="outputDb"
                accent="var(--color-accent-orange)"
                transform={toDbPercent}
            />
            <GrinderTelemetryMeter
                deviceId={deviceId}
                label="Gate"
                telemetryKey="gateOpen"
                accent="var(--color-accent-cyan)"
            />
            <GrinderTelemetryMeter
                deviceId={deviceId}
                label="Sag"
                telemetryKey="sagVoltage"
                accent="var(--color-accent-orange)"
                transform={(value) => Math.max(0, Math.min(1, value))}
            />
            <GrinderTelemetryMeter
                deviceId={deviceId}
                label="Warm"
                telemetryKey="neuralWarmupProgress"
                accent="var(--color-accent-lavender)"
            />
            <GrinderTelemetryMeter
                deviceId={deviceId}
                label="Est. cost"
                telemetryKey="neuralCpuPercent"
                accent="var(--color-accent-lavender)"
                transform={(value) => value / 100}
            />
        </div>
    );
}
