import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { CompressorCurve } from '#/components/daw/visualizers/CompressorCurve';
import { DistortionCurve } from '#/components/daw/visualizers/DistortionCurve';
import { Grid, Row, Stack } from '#/components/layout';

import {
    getGrinderSupportedChainOrder,
    type GrinderPatch,
    type GrinderPedal,
    type GrinderPedalType,
    type GrinderSupportedChainPedalType,
} from '../../../models/GrinderPatch';
import { commitGrinderChoice } from '../../../useCases/grinderParamBridge/commitGrinderChoice';
import { getAudioParamKeyForPedal } from '../../../useCases/grinderParamBridge/getAudioParamKeyForPedal';
import { DEFAULT_GRINDER_PEDAL_PARAMS } from '../../../useCases/grinderParamBridge/helpers';
import { moveGrinderPedalInChainWithAudio } from '../../../useCases/grinderParamBridge/moveGrinderPedalInChainWithAudio';
import { useGrinderParameterControl } from '../useGrinderParameterControl';

import { formatValue, STAGE_GRID_CLASSES } from './grinderPanelModel';
import { StatusMeter } from './GrinderPanelPrimitives';

type SupportedPedalControl = {
    label: string;
    type: GrinderPedalType;
    defaults: GrinderPedal;
    params: Array<{
        key: string;
        label: string;
        min: number;
        max: number;
        step: number;
        defaultValue: number;
        unit?: string;
    }>;
};

const DRIVE_CONTROLS: readonly SupportedPedalControl[] = [
    {
        label: 'Compressor',
        type: 'compressor',
        defaults: {
            id: 'comp1',
            type: 'compressor',
            enabled: false,
            params: DEFAULT_GRINDER_PEDAL_PARAMS.compressor,
        },
        params: [
            {
                key: 'threshold',
                label: 'Threshold',
                min: -40,
                max: 0,
                step: 1,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.compressor.threshold,
                unit: 'dB',
            },
            {
                key: 'ratio',
                label: 'Ratio',
                min: 1,
                max: 8,
                step: 0.5,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.compressor.ratio,
            },
            {
                key: 'attack',
                label: 'Attack',
                min: 1,
                max: 50,
                step: 1,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.compressor.attack,
                unit: 'ms',
            },
            {
                key: 'release',
                label: 'Release',
                min: 50,
                max: 400,
                step: 5,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.compressor.release,
                unit: 'ms',
            },
        ],
    },
    {
        label: 'Overdrive',
        type: 'overdrive',
        defaults: {
            id: 'od1',
            type: 'overdrive',
            enabled: false,
            params: DEFAULT_GRINDER_PEDAL_PARAMS.overdrive,
        },
        params: [
            {
                key: 'drive',
                label: 'Drive',
                min: 0,
                max: 10,
                step: 0.1,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.overdrive.drive,
            },
            {
                key: 'tone',
                label: 'Tone',
                min: 0,
                max: 10,
                step: 0.1,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.overdrive.tone,
            },
            {
                key: 'level',
                label: 'Level',
                min: 0,
                max: 10,
                step: 0.1,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.overdrive.level,
            },
        ],
    },
    {
        label: 'Distortion',
        type: 'distortion',
        defaults: {
            id: 'dist1',
            type: 'distortion',
            enabled: false,
            params: DEFAULT_GRINDER_PEDAL_PARAMS.distortion,
        },
        params: [
            {
                key: 'drive',
                label: 'Drive',
                min: 0,
                max: 10,
                step: 0.1,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.distortion.drive,
            },
            {
                key: 'tone',
                label: 'Tone',
                min: 0,
                max: 10,
                step: 0.1,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.distortion.tone,
            },
            {
                key: 'level',
                label: 'Level',
                min: 0,
                max: 10,
                step: 0.1,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.distortion.level,
            },
        ],
    },
    {
        label: 'Fuzz',
        type: 'fuzz',
        defaults: {
            id: 'fuzz1',
            type: 'fuzz',
            enabled: false,
            params: DEFAULT_GRINDER_PEDAL_PARAMS.fuzz,
        },
        params: [
            {
                key: 'fuzz',
                label: 'Fuzz',
                min: 0,
                max: 10,
                step: 0.1,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.fuzz.fuzz,
            },
            {
                key: 'tone',
                label: 'Tone',
                min: 0,
                max: 10,
                step: 0.1,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.fuzz.tone,
            },
            {
                key: 'level',
                label: 'Level',
                min: 0,
                max: 10,
                step: 0.1,
                defaultValue: DEFAULT_GRINDER_PEDAL_PARAMS.fuzz.level,
            },
        ],
    },
];

function get_drive_control_for_pedal_type(pedal_type: GrinderPedalType): SupportedPedalControl | undefined {
    return DRIVE_CONTROLS.find((control) => control.type === pedal_type);
}

function getDrivePedal(patch: GrinderPatch): GrinderPedal | undefined {
    return (
        patch.prePedals.find((pedal) => pedal.type === 'distortion') ??
        patch.prePedals.find((pedal) => pedal.type === 'overdrive') ??
        patch.prePedals.find((pedal) => pedal.type === 'fuzz')
    );
}

function pedalParam(patch: GrinderPatch, pedal_type: GrinderPedalType, key: string, fallback: number): number {
    return patch.prePedals.find((pedal) => pedal.type === pedal_type)?.params[key] ?? fallback;
}

function DriveSurfaceCard({ patch }: { patch: GrinderPatch }): ReactElement {
    const drivePedal = getDrivePedal(patch);
    const driveAmount = drivePedal?.params.drive ?? drivePedal?.params.fuzz ?? 0;
    const toneAmount = drivePedal?.params.tone ?? 5;
    const driveMix = patch.outputMix;

    return (
        <Stack gap={3} className="grinder-window p-3">
            <Row align="start" justify="between" wrap gap={2}>
                <div>
                    <div className="text-dense uppercase tracking-[0.28em] text-[var(--color-accent-peach)]">
                        Drive Surface
                    </div>
                    <div className="mt-1 text-lg font-semibold text-text-primary">
                        {drivePedal?.type ?? 'No drive block'}
                    </div>
                </div>
                <DawPluginLed tone="amber">{drivePedal?.enabled ? 'Live' : 'Bypassed'}</DawPluginLed>
            </Row>
            <DistortionCurve drive={driveAmount * 10} tone={toneAmount * 800} mix={driveMix} width={320} height={152} />
            <Grid gap={2} className="grid-cols-[repeat(auto-fit,minmax(min(100%,4.5rem),1fr))]">
                <StatusMeter
                    label="OD"
                    value={pedalParam(patch, 'overdrive', 'drive', 0) / 10}
                    accent="var(--color-accent-amber)"
                />
                <StatusMeter
                    label="Dist"
                    value={pedalParam(patch, 'distortion', 'drive', 0) / 10}
                    accent="var(--color-accent-peach)"
                />
                <StatusMeter
                    label="Fuzz"
                    value={pedalParam(patch, 'fuzz', 'fuzz', 0) / 10}
                    accent="var(--color-accent-lavender)"
                />
            </Grid>
        </Stack>
    );
}

function SustainCard({ patch }: { patch: GrinderPatch }): ReactElement {
    const compressor = patch.prePedals.find((pedal) => pedal.type === 'compressor');
    return (
        <Stack gap={3} className="grinder-window p-3">
            <div>
                <div className="text-dense uppercase tracking-[0.28em] text-[var(--color-accent-cyan)]">Sustain</div>
                <div className="mt-1 text-lg font-semibold text-text-primary">Gate and squeeze</div>
            </div>
            <CompressorCurve
                threshold={compressor?.params.threshold ?? patch.gateThreshold}
                ratio={compressor?.params.ratio ?? 2}
                knee={6}
                makeup={0}
                width={210}
                height={152}
            />
            <Grid gap={2} className="grid-cols-[repeat(auto-fit,minmax(min(100%,4.5rem),1fr))]">
                <StatusMeter label="Gate" value={patch.gateEnabled ? 1 : 0} accent="var(--color-accent-cyan)" />
                <StatusMeter label="Comp" value={compressor?.enabled ? 1 : 0} accent="var(--color-accent-peach)" />
            </Grid>
        </Stack>
    );
}

function DriveStage({ patch }: { patch: GrinderPatch }): ReactElement {
    return (
        <div className={STAGE_GRID_CLASSES}>
            <DriveSurfaceCard patch={patch} />
            <SustainCard patch={patch} />
        </div>
    );
}

function togglePedalEnabled(deviceId: string, pedalType: GrinderPedalType, enabled: boolean): void {
    const paramId = getAudioParamKeyForPedal(false, pedalType, 'enabled');
    if (paramId) {
        void commitGrinderChoice(deviceId, paramId, enabled ? 0 : 1);
    }
}

function DriveChainCard({
    deviceId,
    patch,
    pedal_type,
    index,
    count,
}: {
    deviceId: string;
    patch: GrinderPatch;
    pedal_type: GrinderSupportedChainPedalType;
    index: number;
    count: number;
}): ReactElement | null {
    const control = get_drive_control_for_pedal_type(pedal_type);
    if (!control) {
        return null;
    }

    const pedal = patch.prePedals.find((item) => item.type === pedal_type) ?? control.defaults;
    return (
        <div className="rounded-[18px] border border-white/8 bg-black/20 p-3">
            <Row wrap gap={2}>
                <DawPluginToggle
                    pressed={pedal.enabled}
                    tone="amber"
                    size="sm"
                    className="max-w-full wrap-anywhere text-left"
                    onClick={() => togglePedalEnabled(deviceId, pedal_type, pedal.enabled)}
                >
                    {`${index + 1} ${control.label}`}
                </DawPluginToggle>
                <DawPluginChip
                    tone="steel"
                    size="sm"
                    disabled={index === 0}
                    aria-label={`Move ${control.label} left`}
                    onClick={() => {
                        void moveGrinderPedalInChainWithAudio(deviceId, false, pedal_type, 'left');
                    }}
                >
                    Left
                </DawPluginChip>
                <DawPluginChip
                    tone="steel"
                    size="sm"
                    disabled={index === count - 1}
                    aria-label={`Move ${control.label} right`}
                    onClick={() => {
                        void moveGrinderPedalInChainWithAudio(deviceId, false, pedal_type, 'right');
                    }}
                >
                    Right
                </DawPluginChip>
            </Row>
        </div>
    );
}

function DriveChainList({
    deviceId,
    patch,
    chain_order,
}: {
    deviceId: string;
    patch: GrinderPatch;
    chain_order: GrinderSupportedChainPedalType[];
}): ReactElement {
    return (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12.5rem),1fr))] gap-2">
            {chain_order.map((pedal_type, index) => (
                <DriveChainCard
                    key={`chain-${pedal_type}`}
                    deviceId={deviceId}
                    patch={patch}
                    pedal_type={pedal_type}
                    index={index}
                    count={chain_order.length}
                />
            ))}
        </div>
    );
}

function DriveChainOrder({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    const chain_order = getGrinderSupportedChainOrder(patch.prePedals, { include_missing: false });

    return (
        <div className="grinder-window col-span-full flex min-w-0 flex-col gap-3 p-3">
            <Row justify="between" gap={3}>
                <div>
                    <div className="text-dense uppercase tracking-[0.28em] text-[var(--color-accent-cyan)]">
                        Chain order
                    </div>
                    <div className="mt-1 text-sm text-text-secondary">
                        Supported front-end pedals move in the live signal path.
                    </div>
                </div>
                <DawPluginLed tone="amber">{chain_order.length > 0 ? 'Live' : 'Empty'}</DawPluginLed>
            </Row>
            {chain_order.length > 0 ? (
                <DriveChainList deviceId={deviceId} patch={patch} chain_order={chain_order} />
            ) : (
                <div className="rounded-[18px] border border-dashed border-white/10 bg-black/18 px-4 py-4 text-[13px] text-text-primary">
                    Front-end chain order appears here once a supported pedal exists in the pre-amp lane.
                </div>
            )}
        </div>
    );
}

function DrivePedalKnob({
    deviceId,
    pedalType,
    pedalLabel,
    param,
    value,
}: {
    deviceId: string;
    pedalType: GrinderPedalType;
    pedalLabel: string;
    param: SupportedPedalControl['params'][number];
    value: number;
}): ReactElement | null {
    const paramId = getAudioParamKeyForPedal(false, pedalType, param.key);
    const { preview, control } = useGrinderParameterControl(deviceId, {
        id: paramId ?? `pre${pedalType}${param.key}`,
        defaultValue: param.defaultValue,
        name: `${pedalLabel} ${param.label}`,
    });
    if (!paramId) {
        return null;
    }
    const displayValue = preview ?? value;
    return (
        <Stack
            align="center"
            gap={1}
            onPointerCancelCapture={control.cancel}
            onLostPointerCaptureCapture={control.cancel}
        >
            <RotaryKnob
                aria-label={`${pedalLabel} ${param.label}`}
                value={displayValue}
                onChange={control.change}
                gestureAuthority={control.gestureAuthority}
                onGestureCancel={control.cancel}
                min={param.min}
                max={param.max}
                step={param.step}
                defaultValue={param.defaultValue}
                size="sm"
            />
            <span className="text-dense uppercase tracking-[0.22em] text-text-secondary">{param.label}</span>
            <span className="font-mono text-dense text-text-primary">{formatValue(displayValue, param.unit)}</span>
        </Stack>
    );
}

function DrivePedalCard({
    deviceId,
    control,
    pedal,
}: {
    deviceId: string;
    control: SupportedPedalControl;
    pedal: GrinderPedal;
}): ReactElement {
    return (
        <Stack gap={3} className="grinder-window p-3">
            <Row as="label" justify="between" gap={3}>
                <span className="text-compact uppercase tracking-[0.24em] text-[var(--color-accent-amber)]">
                    {control.label}
                </span>
                <DawPluginToggle
                    pressed={pedal.enabled}
                    tone="amber"
                    size="sm"
                    onClick={() => togglePedalEnabled(deviceId, control.type, pedal.enabled)}
                >
                    {pedal.enabled ? 'On' : 'Off'}
                </DawPluginToggle>
            </Row>
            <Row align="stretch" wrap gap={2.5}>
                {control.params.map((param) => (
                    <DrivePedalKnob
                        key={`${deviceId}:${control.type}:${param.key}`}
                        deviceId={deviceId}
                        pedalType={control.type}
                        pedalLabel={control.label}
                        param={param}
                        value={pedal.params[param.key] ?? param.defaultValue}
                    />
                ))}
            </Row>
        </Stack>
    );
}

function DriveDeck({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12.5rem),1fr))] gap-3">
            <DriveChainOrder deviceId={deviceId} patch={patch} />
            {DRIVE_CONTROLS.map((control) => {
                const pedal = patch.prePedals.find((item) => item.type === control.type) ?? control.defaults;
                return <DrivePedalCard key={control.type} deviceId={deviceId} control={control} pedal={pedal} />;
            })}
        </div>
    );
}

export function GrinderDriveSection({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <>
            <div className="contents">
                <DriveDeck deviceId={deviceId} patch={patch} />
            </div>
            <DriveStage patch={patch} />
        </>
    );
}
