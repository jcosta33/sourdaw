import { type ReactElement } from 'react';

import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { Grid, Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';

import { type GrinderPatch } from '../../../models/GrinderPatch';
import { getGrinderTelemetry, grinderTelemetryStore } from '../../../stores/grinderTelemetryStore';
import { commitGrinderChoice } from '../../../useCases/grinderParamBridge/commitGrinderChoice';

import { STAGE_GRID_CLASSES, toDbPercent } from './grinderPanelModel';
import { GrinderKnob, GrinderTelemetryMeter, StatusMeter } from './GrinderPanelPrimitives';

function TelemetryReadout({ deviceId }: { deviceId: string }): ReactElement {
    const allTelemetry = useStore(grinderTelemetryStore, {});
    const telemetry = allTelemetry[deviceId] ?? getGrinderTelemetry(deviceId);
    return (
        <>
            <div>gate-env {telemetry.gateEnvelopeDb.toFixed(1)} dB</div>
            <div>latency {telemetry.latency.toFixed(0)} smp</div>
        </>
    );
}

function LabStage({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <div className={STAGE_GRID_CLASSES}>
            <Stack gap={3} className="grinder-window p-3">
                <div>
                    <div className="text-dense uppercase tracking-[0.28em] text-[var(--color-accent-orange)]">
                        Diagnostics
                    </div>
                    <div className="mt-1 text-lg font-semibold text-text-primary">Feel check</div>
                </div>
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
                    label="Output"
                    telemetryKey="outputDb"
                    accent="var(--color-accent-peach)"
                    transform={toDbPercent}
                />
                <div className="rounded-[20px] border border-white/8 bg-black/25 p-3 font-mono text-[12px] text-text-primary">
                    <TelemetryReadout deviceId={deviceId} />
                    <div>xformer {patch.transformerDrive.toFixed(2)}</div>
                    <div>nfb {patch.negFeedback.toFixed(2)}</div>
                </div>
            </Stack>
            <Stack gap={3} className="grinder-window p-3">
                <div className="text-dense uppercase tracking-[0.28em] text-[var(--color-accent-amber)]">
                    What lives here
                </div>
                <Grid gap={2} className="grid-cols-[repeat(auto-fit,minmax(min(100%,4.5rem),1fr))]">
                    <StatusMeter
                        label="Bias"
                        value={Math.max(0, Math.min(1, patch.tubeBias))}
                        accent="var(--color-accent-orange)"
                    />
                    <StatusMeter
                        label="NFB"
                        value={Math.max(0, Math.min(1, patch.negFeedback))}
                        accent="var(--color-accent-amber)"
                    />
                </Grid>
            </Stack>
        </div>
    );
}

function LabGateToggle({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <Stack gap={3} className="grinder-window min-w-0 max-w-full basis-[220px] px-3 py-3">
            <div className="text-dense uppercase tracking-[0.24em] text-[var(--color-accent-cyan)]">Gate</div>
            <DawPluginToggle
                pressed={patch.gateEnabled}
                tone="cyan"
                size="sm"
                onClick={() => {
                    void commitGrinderChoice(deviceId, 'gateEnabled', patch.gateEnabled ? 0 : 1);
                }}
            >
                {patch.gateEnabled ? 'Gate On' : 'Gate Off'}
            </DawPluginToggle>
            <div className="text-xs text-text-primary">
                Enable the gate before dialing threshold, attack, or release.
            </div>
        </Stack>
    );
}

function LabGateAndSagKnobs({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <>
            <GrinderKnob
                deviceId={deviceId}
                value={patch.gateThreshold}
                param="gateThreshold"
                label="Gate"
                min={-80}
                max={0}
                step={1}
                defaultValue={-60}
                unit="dB"
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.gateAttack}
                param="gateAttack"
                label="G Atk"
                min={0.1}
                max={50}
                step={0.1}
                defaultValue={2}
                unit="ms"
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.gateRelease}
                param="gateRelease"
                label="G Rel"
                min={5}
                max={500}
                step={1}
                defaultValue={120}
                unit="ms"
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.sagAmount}
                param="sagAmount"
                label="Sag"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.4}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.sagRecovery}
                param="sagRecovery"
                label="Recovery"
                min={10}
                max={2000}
                step={10}
                defaultValue={200}
                unit="ms"
            />
        </>
    );
}

function LabTransformerKnobs({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <>
            <GrinderKnob
                deviceId={deviceId}
                value={patch.negFeedback}
                param="negFeedback"
                label="NFB"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.5}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.transformerDrive}
                param="transformerDrive"
                label="Drive"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.3}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.transformerHysteresis}
                param="transformerHysteresis"
                label="Hyst"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.3}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.transformerLfSaturation}
                param="transformerLfSaturation"
                label="LF Sat"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.3}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.tubeBias}
                param="tubeBias"
                label="Bias"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.5}
            />
        </>
    );
}

function LabControls({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <Row align="start" wrap gap={3}>
            <LabGateToggle deviceId={deviceId} patch={patch} />
            <Row align="start" wrap gap={3}>
                <LabGateAndSagKnobs deviceId={deviceId} patch={patch} />
                <LabTransformerKnobs deviceId={deviceId} patch={patch} />
            </Row>
        </Row>
    );
}

export function GrinderLabSection({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <>
            <div className="contents">
                <LabControls deviceId={deviceId} patch={patch} />
            </div>
            <LabStage deviceId={deviceId} patch={patch} />
        </>
    );
}
