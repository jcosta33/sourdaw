import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';

import {
    type GrinderCabType,
    GRINDER_CAB_LIBRARY,
    type GrinderMic,
    type GrinderPatch,
} from '../../../models/GrinderPatch';
import { setGrinderMicParamWithAudio } from '../../../useCases/grinderParamBridge/setGrinderMicParamWithAudio';
import { SpeakerField } from '../SpeakerField';

import { STAGE_GRID_CLASSES } from './grinderPanelModel';
import { GrinderKnob, StatusMeter } from './GrinderPanelPrimitives';

const CAB_MODES: ReadonlyArray<{ id: GrinderCabType; label: string; description: string }> = [
    { id: 'ir', label: 'IR', description: 'Cabinet IR only' },
    { id: 'parametric', label: 'Parametric', description: 'Speaker model only' },
    { id: 'both', label: 'Both', description: 'IR and speaker shaping' },
];

const ROUTING_PRESETS: ReadonlyArray<{
    id: GrinderPatch['routingMode'];
    label: string;
    description: string;
}> = [
    { id: 'serial', label: 'Serial', description: 'Single straight cab lane.' },
    { id: 'parallel', label: 'Parallel', description: 'Blend the selected cab lane with a parallel contrast lane.' },
    { id: 'wet-dry-wet', label: 'Wet/Dry/Wet', description: 'Keep a dry core under the cabinet lanes.' },
    { id: 'dual-amp', label: 'Dual Amp', description: 'Run a contrasting second derived amp lane.' },
];

const MIC_DEFAULTS = {
    1: { positionX: 0.3, positionY: 0.1, distance: 0.2 },
    2: { positionX: 0.6, positionY: 0.3, distance: 0.5 },
} as const;

function get_cab_voice_label(cab_ir_id: string): string {
    return GRINDER_CAB_LIBRARY.find((cabinet) => cabinet.id === cab_ir_id)?.label ?? '4x12 Tight';
}

function get_cab_mode_label(cab_type: GrinderCabType): string {
    return CAB_MODES.find((mode) => mode.id === cab_type)?.label ?? 'Both';
}

function get_routing_preset_label(routing_mode: GrinderPatch['routingMode']): string {
    return ROUTING_PRESETS.find((mode) => mode.id === routing_mode)?.label ?? 'Serial';
}

function MicPositionControls({
    deviceId,
    mic,
    micState,
}: {
    deviceId: string;
    mic: 1 | 2;
    micState: GrinderMic;
}): ReactElement {
    const defaults = MIC_DEFAULTS[mic];
    return (
        <Stack gap={1}>
            <span className="text-caption uppercase text-text-secondary tracking-wider font-semibold">Mic {mic}</span>
            <Row align="stretch" wrap gap={2}>
                <RotaryKnob
                    aria-label={`Mic ${mic} horizontal position`}
                    value={micState.positionX}
                    onChange={(value) => setGrinderMicParamWithAudio(deviceId, mic, 'positionX', value)}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={defaults.positionX}
                    size="sm"
                />
                <RotaryKnob
                    aria-label={`Mic ${mic} vertical position`}
                    value={micState.positionY}
                    onChange={(value) => setGrinderMicParamWithAudio(deviceId, mic, 'positionY', value)}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={defaults.positionY}
                    size="sm"
                />
                <RotaryKnob
                    aria-label={`Mic ${mic} distance`}
                    value={micState.distance}
                    onChange={(value) => setGrinderMicParamWithAudio(deviceId, mic, 'distance', value)}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={defaults.distance}
                    size="sm"
                />
            </Row>
        </Stack>
    );
}

function CabStage({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <div className={STAGE_GRID_CLASSES}>
            <Stack gap={3} className="grinder-window p-3">
                <Row align="start" justify="between" wrap gap={2}>
                    <div>
                        <div className="text-dense uppercase tracking-[0.28em] text-[var(--color-accent-cyan)]">
                            Cab stage
                        </div>
                        <div className="mt-1 text-lg font-semibold text-text-primary">Speaker field</div>
                    </div>
                    <DawPluginLed tone="amber">{patch.cabEnabled ? 'Cab In' : 'Cab Out'}</DawPluginLed>
                </Row>
                <SpeakerField key={deviceId} deviceId={deviceId} patch={patch} />
                <Grid gap={2} className="grid-cols-[repeat(auto-fit,minmax(min(100%,4.5rem),1fr))]">
                    <StatusMeter label="Thump" value={patch.backEmf} accent="var(--color-accent-cyan)" />
                    <StatusMeter label="Breakup" value={patch.coneBreakup} accent="var(--color-accent-peach)" />
                    <StatusMeter label="Damp" value={patch.cabDamping} accent="var(--color-accent-lavender)" />
                </Grid>
                <Row align="stretch" wrap gap={2}>
                    <MicPositionControls deviceId={deviceId} mic={1} micState={patch.mic1} />
                    {patch.mic2.enabled ? (
                        <MicPositionControls deviceId={deviceId} mic={2} micState={patch.mic2} />
                    ) : null}
                </Row>
            </Stack>
            <Stack gap={3} className="grinder-window p-3">
                <div className="text-dense uppercase tracking-[0.28em] text-[var(--color-accent-amber)]">Cab notes</div>
                <div className="rounded-[20px] border border-white/8 bg-black/30 p-3">
                    <div className="text-dense uppercase tracking-[0.2em] text-text-primary">Readout</div>
                    <Stack gap={1.5} className="mt-2 font-mono text-[12px] text-text-primary">
                        <div>voice {get_cab_voice_label(patch.cabIrId)}</div>
                        <div>mode {get_cab_mode_label(patch.cabType)}</div>
                        <div>route {get_routing_preset_label(patch.routingMode)}</div>
                        <div>mic-x {patch.mic1.positionX.toFixed(2)}</div>
                        <div>mic-y {patch.mic1.positionY.toFixed(2)}</div>
                        <div>damp {patch.cabDamping.toFixed(2)}</div>
                        <div>res-q {patch.cabResonanceQ.toFixed(2)}</div>
                    </Stack>
                </div>
            </Stack>
        </div>
    );
}

function CabKnobs({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <Row align="start" wrap gap={3}>
            <GrinderKnob
                deviceId={deviceId}
                value={patch.cabResonanceFreq}
                param="cabResonanceFreq"
                label="Res Freq"
                min={40}
                max={200}
                step={1}
                defaultValue={80}
                unit="Hz"
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.cabResonanceQ}
                param="cabResonanceQ"
                label="Res Q"
                min={0.5}
                max={10}
                step={0.1}
                defaultValue={2}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.cabDamping}
                param="cabDamping"
                label="Damping"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.5}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.coneBreakup}
                param="coneBreakup"
                label="Breakup"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.3}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.backEmf}
                param="backEmf"
                label="Back EMF"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.2}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.roomAmount}
                param="roomAmount"
                label="Room"
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.1}
            />
        </Row>
    );
}

function CabToggles({
    patch,
    replacePatch,
}: {
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
}): ReactElement {
    return (
        <Stack gap={3} className="grinder-window min-w-0 max-w-full basis-[210px] px-3 py-3">
            <div className="text-dense uppercase tracking-[0.24em] text-[var(--color-accent-cyan)]">Cab toggles</div>
            <Row align="stretch" wrap gap={2}>
                <DawPluginToggle
                    pressed={patch.cabEnabled}
                    tone="cyan"
                    size="sm"
                    onClick={() => replacePatch({ ...patch, cabEnabled: !patch.cabEnabled })}
                >
                    {patch.cabEnabled ? 'Cab Enabled' : 'Cab Bypassed'}
                </DawPluginToggle>
                <DawPluginToggle
                    pressed={patch.cabOpenBack}
                    tone="peach"
                    size="sm"
                    onClick={() => replacePatch({ ...patch, cabOpenBack: !patch.cabOpenBack })}
                >
                    {patch.cabOpenBack ? 'Open Back' : 'Closed Back'}
                </DawPluginToggle>
            </Row>
        </Stack>
    );
}

function CabVoiceControls({
    patch,
    replacePatch,
}: {
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
}): ReactElement {
    return (
        <Stack gap={3} className="grinder-window min-w-0 max-w-full basis-[280px] px-3 py-3">
            <div className="text-dense uppercase tracking-[0.24em] text-[var(--color-accent-cyan)]">Cab voice</div>
            <div className="grid gap-2">
                {GRINDER_CAB_LIBRARY.map((cabinet) => (
                    <DawPluginChip
                        key={cabinet.id}
                        choice
                        active={patch.cabIrId === cabinet.id}
                        tone="cyan"
                        size="sm"
                        shape="soft"
                        className="justify-start py-2 text-left text-compact"
                        onClick={() => replacePatch({ ...patch, cabIrId: cabinet.id })}
                    >
                        {cabinet.label}
                    </DawPluginChip>
                ))}
            </div>
        </Stack>
    );
}

function CabModeControls({
    patch,
    replacePatch,
}: {
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
}): ReactElement {
    return (
        <Stack gap={3} className="grinder-window min-w-0 max-w-full basis-[260px] px-3 py-3">
            <div className="text-dense uppercase tracking-[0.24em] text-[var(--color-accent-amber)]">Cab mode</div>
            <div className="grid gap-2">
                {CAB_MODES.map((mode) => (
                    <DawPluginChip
                        key={mode.id}
                        choice
                        active={patch.cabType === mode.id}
                        tone="amber"
                        size="sm"
                        shape="soft"
                        className="justify-start py-2 text-left text-compact"
                        onClick={() => replacePatch({ ...patch, cabType: mode.id })}
                    >
                        {mode.label}
                    </DawPluginChip>
                ))}
            </div>
        </Stack>
    );
}

function RoutingControls({
    patch,
    replacePatch,
}: {
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
}): ReactElement {
    return (
        <Stack gap={3} className="grinder-window min-w-0 max-w-full basis-[280px] px-3 py-3">
            <div className="text-dense uppercase tracking-[0.24em] text-[var(--color-accent-peach)]">
                Routing preset
            </div>
            <div className="grid gap-2">
                {ROUTING_PRESETS.map((preset) => (
                    <DawPluginChip
                        key={preset.id}
                        choice
                        active={patch.routingMode === preset.id}
                        tone="peach"
                        size="sm"
                        shape="soft"
                        className="justify-start py-2 text-left text-compact"
                        onClick={() => replacePatch({ ...patch, routingMode: preset.id })}
                    >
                        {preset.label}
                    </DawPluginChip>
                ))}
            </div>
        </Stack>
    );
}

function CabControls({
    deviceId,
    patch,
    replacePatch,
}: {
    deviceId: string;
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
}): ReactElement {
    return (
        <Stack gap={3}>
            <CabKnobs deviceId={deviceId} patch={patch} />
            <Grid gap={3} className="grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] items-start">
                <CabToggles patch={patch} replacePatch={replacePatch} />
                <CabVoiceControls patch={patch} replacePatch={replacePatch} />
                <CabModeControls patch={patch} replacePatch={replacePatch} />
                <RoutingControls patch={patch} replacePatch={replacePatch} />
            </Grid>
        </Stack>
    );
}

export function GrinderCabSection({
    deviceId,
    patch,
    replacePatch,
}: {
    deviceId: string;
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
}): ReactElement {
    return (
        <>
            <div className="contents">
                <CabControls deviceId={deviceId} patch={patch} replacePatch={replacePatch} />
            </div>
            <CabStage deviceId={deviceId} patch={patch} />
        </>
    );
}
