import { type ReactElement } from 'react';

import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';

import { type GrinderEngineMode, GRINDER_NEURAL_LIBRARY, type GrinderPatch } from '../../../models/GrinderPatch';
import { getGrinderTelemetry, grinderTelemetryStore } from '../../../stores/grinderTelemetryStore';
import { exportGrinderNeuralModel } from '../../../useCases/exportGrinderNeuralModel';
import { ImportedNeuralLibraryCard } from '../../components/ImportedNeuralLibraryCard';
import { getGrinderNeuralCostFeedback } from '../neuralCostFeedback';

import { STAGE_GRID_CLASSES } from './grinderPanelModel';
import { GrinderKnob, GrinderTelemetryMeter } from './GrinderPanelPrimitives';
import { type GrinderNeuralLibrary } from './useGrinderNeuralLibrary';

const ENGINE_MODES: ReadonlyArray<{ id: GrinderEngineMode; label: string; description: string }> = [
    { id: 'circuit', label: 'Circuit', description: 'Full amp controls, no capture in the loop' },
    { id: 'capture', label: 'Capture', description: 'Run the loaded capture and keep the amp mostly out of it' },
    { id: 'hybrid', label: 'Hybrid', description: 'Blend the circuit path with the loaded capture' },
];

function get_engine_mode_label(engine_mode: GrinderEngineMode): string {
    return ENGINE_MODES.find((mode) => mode.id === engine_mode)?.label ?? 'Circuit';
}

function get_neural_placement_label(placement: GrinderPatch['neuralPlacement']): string {
    return placement === 'amp-capture' ? 'Amp capture' : 'Rig capture';
}

function get_neural_path_status(patch: GrinderPatch): string {
    if (patch.engineMode === 'circuit') {
        return 'Circuit amp only. Neural capture is bypassed.';
    }
    if (patch.engineMode === 'capture') {
        return patch.neuralPlacement === 'amp-capture'
            ? 'Capture replaces the amp stage while the rest of the rig stays in line.'
            : 'Capture stands in for the full rig path.';
    }

    return patch.neuralPlacement === 'amp-capture'
        ? `Circuit amp and capture are blended at ${Math.round(patch.neuralMix * 100)}%.`
        : 'Circuit amp feeds the rig chain while the capture provides the full rig voice.';
}

function NeuralTelemetryReadout({
    deviceId,
    engineMode,
}: {
    deviceId: string;
    engineMode: GrinderEngineMode;
}): ReactElement {
    const allTelemetry = useStore(grinderTelemetryStore, {});
    const telemetry = allTelemetry[deviceId] ?? getGrinderTelemetry(deviceId);
    const feedback = getGrinderNeuralCostFeedback(engineMode, telemetry.neuralCpuPercent);
    return (
        <>
            Warmup {Math.round(telemetry.neuralWarmupProgress * 100)}% · {feedback}
        </>
    );
}

function NeuralStage({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    const modelName = patch.neuralModelName || 'Factory Voice A';
    const statusLabel = patch.engineMode === 'circuit' ? 'Idle' : 'Active';

    return (
        <div className={STAGE_GRID_CLASSES}>
            <Stack gap={3} className="grinder-window p-3">
                <Row align="start" justify="between" wrap gap={2}>
                    <div>
                        <div className="text-dense uppercase tracking-[0.28em] text-[var(--color-accent-lavender)]">
                            Capture engine
                        </div>
                        <div className="mt-1 text-lg font-semibold wrap-anywhere text-text-primary">{modelName}</div>
                        <div className="text-xs text-text-secondary">
                            {patch.neuralModelFamily} ·{' '}
                            {patch.neuralPlacement === 'amp-capture' ? 'Amp capture' : 'Rig capture'}
                        </div>
                    </div>
                    <DawPluginLed tone="amber">{statusLabel}</DawPluginLed>
                </Row>
                <div className="rounded-[20px] border border-white/8 bg-black/30 p-4">
                    <Row justify="between" className="text-dense uppercase tracking-[0.24em] text-text-primary">
                        <span>Blend</span>
                        <span>{Math.round(patch.neuralMix * 100)}%</span>
                    </Row>
                    <div className="mt-3 h-3 overflow-hidden rounded-full bg-white/6">
                        <div
                            className="h-full rounded-full bg-[linear-gradient(90deg,var(--color-accent-lavender),var(--color-accent-cyan))]"
                            style={{ width: `${patch.neuralMix * 100}%` }}
                        />
                    </div>
                    <Grid gap={2} className="grid-cols-[repeat(auto-fit,minmax(min(100%,4.5rem),1fr))] mt-4">
                        <GrinderTelemetryMeter
                            deviceId={deviceId}
                            label="Est. cost"
                            telemetryKey="neuralCpuPercent"
                            accent="var(--color-accent-lavender)"
                            transform={(value) => value / 100}
                        />
                        <GrinderTelemetryMeter
                            deviceId={deviceId}
                            label="Warm"
                            telemetryKey="neuralWarmupProgress"
                            accent="var(--color-accent-cyan)"
                        />
                    </Grid>
                </div>
            </Stack>
            <NeuralSignalPath patch={patch} />
        </div>
    );
}

function NeuralSignalPath({ patch }: { patch: GrinderPatch }): ReactElement {
    return (
        <Stack gap={3} className="grinder-window p-3">
            <div className="text-dense uppercase tracking-[0.28em] text-[var(--color-accent-cyan)]">Signal path</div>
            <div className="grid gap-2">
                <div className="rounded-[16px] border border-white/8 bg-black/20 px-3 py-2.5">
                    <div className="text-dense uppercase tracking-[0.2em] text-text-primary">Mode</div>
                    <div className="mt-1 text-sm font-medium text-text-primary">
                        {get_engine_mode_label(patch.engineMode)}
                    </div>
                </div>
                <div className="rounded-[16px] border border-white/8 bg-black/20 px-3 py-2.5">
                    <div className="text-dense uppercase tracking-[0.2em] text-text-primary">Placement</div>
                    <div className="mt-1 text-sm font-medium text-text-primary">
                        {get_neural_placement_label(patch.neuralPlacement)}
                    </div>
                </div>
                <div className="rounded-[16px] border border-white/8 bg-black/20 px-3 py-2.5">
                    <div className="text-dense uppercase tracking-[0.2em] text-text-primary">Status</div>
                    <div className="mt-1 text-xs leading-5 text-text-primary">{get_neural_path_status(patch)}</div>
                </div>
                <div className="rounded-[16px] border border-dashed border-[var(--color-accent-cyan)]/25 bg-[var(--color-accent-cyan)]/6 px-3 py-2.5 text-xs leading-5 text-text-primary">
                    Selecting a library voice now swaps the active built-in capture profile in the live DSP path.
                </div>
            </div>
        </Stack>
    );
}

function NeuralEngineMode({
    patch,
    replacePatch,
}: {
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
}): ReactElement {
    return (
        <Stack grow gap={3} className="grinder-window min-w-0 max-w-full basis-[420px] px-3 py-3">
            <div className="text-dense uppercase tracking-[0.24em] text-[var(--color-accent-lavender)]">
                Engine Mode
            </div>
            <Grid gap={2} className="grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))]">
                {ENGINE_MODES.map((mode) => (
                    <Button
                        variant="bare"
                        size="bare"
                        key={mode.id}
                        type="button"
                        className={`flex flex-col items-start justify-start gap-1 rounded-[16px] border px-3 py-3 text-left whitespace-normal ${
                            patch.engineMode === mode.id
                                ? 'border-[var(--color-accent-lavender)]/60 bg-[var(--color-accent-lavender)]/12'
                                : 'border-white/8 bg-black/20'
                        }`}
                        onClick={() =>
                            replacePatch({
                                ...patch,
                                engineMode: mode.id,
                                neuralEnabled: mode.id !== 'circuit',
                            })
                        }
                    >
                        <div className="text-sm font-medium text-text-primary">{mode.label}</div>
                        <div className="text-xs text-text-primary">{mode.description}</div>
                    </Button>
                ))}
            </Grid>
        </Stack>
    );
}

function NeuralMixKnobs({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <Row align="start" wrap gap={3}>
            <GrinderKnob
                deviceId={deviceId}
                value={patch.neuralMix}
                param="neuralMix"
                label="Blend"
                min={0}
                max={1}
                step={0.01}
                defaultValue={1}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.neuralCpuBudget}
                param="neuralCpuBudget"
                label="CPU"
                min={0}
                max={2}
                step={1}
                defaultValue={1}
            />
        </Row>
    );
}

function NeuralCaptureRole({
    deviceId,
    patch,
    replacePatch,
}: {
    deviceId: string;
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
}): ReactElement {
    return (
        <Stack gap={3} className="grinder-window min-w-0 max-w-full basis-[220px] px-3 py-3">
            <div className="text-dense uppercase tracking-[0.24em] text-[var(--color-accent-cyan)]">Capture Role</div>
            <div className="grid gap-2">
                {[
                    { id: 'amp-capture', label: 'Amp capture' },
                    { id: 'rig-capture', label: 'Rig capture' },
                ].map((placement) => (
                    <Button
                        variant="bare"
                        size="bare"
                        key={placement.id}
                        type="button"
                        className={`rounded-[14px] border px-3 py-2 text-left text-sm ${
                            patch.neuralPlacement === placement.id
                                ? 'border-[var(--color-accent-cyan)]/60 bg-[var(--color-accent-cyan)]/10 text-[var(--color-accent-cyan)]'
                                : 'border-white/8 bg-black/20 text-text-primary'
                        }`}
                        onClick={() =>
                            replacePatch({
                                ...patch,
                                neuralPlacement: placement.id as GrinderPatch['neuralPlacement'],
                            })
                        }
                    >
                        {placement.label}
                    </Button>
                ))}
            </div>
            <div className="text-xs text-text-primary">
                <NeuralTelemetryReadout deviceId={deviceId} engineMode={patch.engineMode} />
            </div>
        </Stack>
    );
}

function NeuralFactoryVoices({
    patch,
    replacePatch,
}: {
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
}): ReactElement {
    return (
        <Stack grow gap={3} className="grinder-window min-w-0 max-w-full basis-[320px] px-3 py-3">
            <div className="text-dense uppercase tracking-[0.24em] text-[var(--color-accent-amber)]">
                Factory Voices
            </div>
            <div className="grid gap-2">
                {GRINDER_NEURAL_LIBRARY.map((model) => {
                    const selected = patch.neuralModelId === model.id;
                    return (
                        <Button
                            variant="bare"
                            size="bare"
                            key={model.id}
                            type="button"
                            className={`flex flex-col items-stretch rounded-[18px] border px-3 py-2 text-left whitespace-normal ${
                                selected
                                    ? 'border-[var(--color-accent-amber)]/60 bg-[var(--color-accent-amber)]/12'
                                    : 'border-white/8 bg-black/20'
                            }`}
                            onClick={() =>
                                replacePatch({
                                    ...patch,
                                    neuralModelId: model.id,
                                    neuralModelName: model.name,
                                    neuralModelFamily: model.family,
                                    neuralModelSource: 'builtin',
                                    neuralModelProfile: null,
                                    neuralPlacement: model.placement,
                                    neuralTier: 'standard',
                                })
                            }
                        >
                            <Row justify="between" wrap gap={2}>
                                <span className="min-w-0 text-sm font-medium wrap-anywhere text-text-primary">
                                    {model.name}
                                </span>
                                <span className="text-dense uppercase tracking-[0.18em] text-text-primary">
                                    {model.family}
                                </span>
                            </Row>
                            <div className="mt-1 text-xs text-text-primary">{model.description}</div>
                        </Button>
                    );
                })}
            </div>
        </Stack>
    );
}

function NeuralImportedCaptures({
    patch,
    neuralLibrary,
}: {
    patch: GrinderPatch;
    neuralLibrary: GrinderNeuralLibrary;
}): ReactElement {
    const neural_library_state = neuralLibrary.state;
    const visible_imported_entries = neuralLibrary.visibleImportedEntries;
    const is_importing_models = neuralLibrary.isImporting;
    return (
        <Stack grow gap={3} className="grinder-window min-w-0 max-w-full basis-[320px] px-3 py-3">
            <Row justify="between" wrap gap={2}>
                <div className="text-dense uppercase tracking-[0.24em] text-[var(--color-accent-cyan)]">
                    Imported captures
                </div>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className="rounded-[14px] border border-[var(--color-accent-cyan)]/30 bg-[var(--color-accent-cyan)]/10 px-3 py-1 text-compact font-medium text-[var(--color-accent-cyan)]"
                    onClick={() => {
                        void neuralLibrary.importNeuralModels();
                    }}
                    disabled={is_importing_models}
                >
                    {is_importing_models ? 'Importing…' : 'Import NAM'}
                </Button>
            </Row>
            {neural_library_state.error ? (
                <div className="rounded-[14px] border border-state-danger/30 bg-state-danger/8 px-3 py-2 text-xs text-state-danger">
                    {neural_library_state.error}
                </div>
            ) : null}
            {visible_imported_entries.length === 0 ? (
                <div className="rounded-[16px] border border-white/8 bg-black/20 px-4 py-4 text-sm text-text-primary">
                    Import one or more documented `.nam` captures to build a reusable Neural library.
                </div>
            ) : (
                <div className="grid gap-2">
                    {visible_imported_entries.map((entry) => {
                        const selected = patch.neuralModelId === entry.id;
                        return (
                            <ImportedNeuralLibraryCard
                                key={entry.id}
                                entry={entry}
                                selected={selected}
                                on_select={neuralLibrary.selectImportedNeuralModel}
                                on_export={exportGrinderNeuralModel}
                                on_remove={(value) => {
                                    void neuralLibrary.removeImportedNeuralModel(value);
                                }}
                            />
                        );
                    })}
                </div>
            )}
        </Stack>
    );
}

function NeuralControls({
    deviceId,
    patch,
    replacePatch,
    neuralLibrary,
}: {
    deviceId: string;
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
    neuralLibrary: GrinderNeuralLibrary;
}): ReactElement {
    return (
        <Stack gap={3} shrink={false}>
            <Row align="start" wrap gap={3}>
                <NeuralEngineMode patch={patch} replacePatch={replacePatch} />
                <NeuralMixKnobs deviceId={deviceId} patch={patch} />
                <NeuralCaptureRole deviceId={deviceId} patch={patch} replacePatch={replacePatch} />
            </Row>
            <Grid gap={3} className="grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))] items-start">
                <NeuralFactoryVoices patch={patch} replacePatch={replacePatch} />
                <NeuralImportedCaptures patch={patch} neuralLibrary={neuralLibrary} />
            </Grid>
        </Stack>
    );
}

export function GrinderNeuralSection({
    deviceId,
    patch,
    replacePatch,
    neuralLibrary,
}: {
    deviceId: string;
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
    neuralLibrary: GrinderNeuralLibrary;
}): ReactElement {
    return (
        <>
            <div className="contents">
                <NeuralControls
                    deviceId={deviceId}
                    patch={patch}
                    replacePatch={replacePatch}
                    neuralLibrary={neuralLibrary}
                />
            </div>
            <NeuralStage deviceId={deviceId} patch={patch} />
        </>
    );
}
