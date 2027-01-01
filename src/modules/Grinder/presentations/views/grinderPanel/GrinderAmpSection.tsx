import { type ReactElement } from 'react';

import { Check } from 'lucide-react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { type GrinderPatch, type GrinderPowerTubeType, type GrinderRectifierType } from '../../../models/GrinderPatch';
import { commitGrinderChoice } from '../../../useCases/grinderParamBridge/commitGrinderChoice';
import {
    AMP_MODELS as AMP_MODEL_IDS,
    POWER_TUBE_TYPES,
    RECTIFIER_TYPES,
} from '../../../useCases/grinderParamBridge/helpers';

import { AMP_MODELS, toDbPercent } from './grinderPanelModel';
import { GrinderKnob, GrinderTelemetryMeter } from './GrinderPanelPrimitives';

const POWER_TUBE_LABELS: Record<GrinderPowerTubeType, string> = { '6l6': '6L6', el34: 'EL34', el84: 'EL84' };
const RECTIFIER_LABELS: Record<GrinderRectifierType, string> = {
    tube: 'Tube',
    'solid-state': 'Solid-state',
    variac: 'Variac',
};

type TonePoint = readonly [number, number];

function ToneResponseChart({ points }: { points: ReadonlyArray<TonePoint> }): ReactElement {
    return (
        <svg
            viewBox="0 0 100 84"
            className="h-[9rem] min-w-0 flex-1 rounded-[18px] bg-black/35 p-2"
            preserveAspectRatio="none"
            aria-label="Tone stack response"
        >
            <defs>
                <linearGradient id="grinder-tone-fill" x1="0" x2="0" y1="0" y2="1">
                    <stop offset="0%" stopColor="rgba(229,168,75,0.30)" />
                    <stop offset="100%" stopColor="rgba(229,168,75,0.02)" />
                </linearGradient>
            </defs>
            <rect x="0" y="0" width="100" height="84" rx="8" fill="rgba(255,255,255,0.02)" />
            <path d="M 0 42 L 100 42" stroke="rgba(255,255,255,0.08)" strokeDasharray="2 3" />
            <path d="M 50 8 L 50 76" stroke="rgba(255,255,255,0.05)" strokeDasharray="2 3" />
            <path
                d={`M ${points.map(([x, y]) => `${x} ${y}`).join(' L ')}`}
                fill="none"
                stroke="var(--color-amber-on-shade)"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
            <path
                d={`M ${points[0]?.[0] ?? 0} 84 L ${points.map(([x, y]) => `${x} ${y}`).join(' L ')} L ${points[points.length - 1]?.[0] ?? 100} 84 Z`}
                fill="url(#grinder-tone-fill)"
            />
        </svg>
    );
}

function AmpStageMeters({ deviceId }: { deviceId: string }): ReactElement {
    return (
        <Stack gap={3} shrink={false}>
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
        </Stack>
    );
}

function ToneResponseStage({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    const points: ReadonlyArray<TonePoint> = [
        [0, 78 - patch.bass * 4],
        [24, 64 - patch.bass * 2],
        [45, 60 - patch.mid * 3.6],
        [68, 64 - patch.treble * 3.4],
        [100, 70 - patch.presence * 2.8],
    ];

    let ampStageLed = 'Classic';
    if (patch.bright) {
        ampStageLed = 'Bright';
    } else if (patch.fat) {
        ampStageLed = 'Fat';
    }

    return (
        <Stack gap={3} className="grinder-window p-3">
            <Row align="start" justify="between" wrap gap={2}>
                <div>
                    <div className="text-dense uppercase tracking-[0.28em] text-[var(--color-accent-amber)]">
                        Amp Stage
                    </div>
                    <div className="mt-1 text-lg font-semibold text-text-primary">
                        {AMP_MODELS.find((model) => model.id === patch.ampModel)?.label ?? 'Custom'}
                    </div>
                    <div className="text-xs text-text-secondary">
                        Channel {patch.channel + 1} · {patch.powerTubeType.toUpperCase()} · {patch.rectifierType}
                    </div>
                </div>
                <DawPluginLed tone="amber">{ampStageLed}</DawPluginLed>
            </Row>
            <Row grow gap={3} className="min-h-0">
                <ToneResponseChart points={points} />
                <AmpStageMeters deviceId={deviceId} />
            </Row>
        </Stack>
    );
}

function AmpToneKnobs({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <Row align="start" wrap gap={3}>
            <GrinderKnob
                deviceId={deviceId}
                value={patch.presence}
                param="presence"
                label="Presence"
                min={0}
                max={10}
                step={0.1}
                defaultValue={5}
            />
            <GrinderKnob
                deviceId={deviceId}
                value={patch.resonance}
                param="resonance"
                label="Resonance"
                min={0}
                max={10}
                step={0.1}
                defaultValue={5}
            />
        </Row>
    );
}

function AmpVoiceSwitches({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <Stack gap={3} className="grinder-window min-w-0 max-w-full grow basis-[260px] px-3 py-3">
            <div className="text-dense uppercase tracking-[0.24em] text-[var(--color-accent-amber)]">
                Voice switches
            </div>
            <Row align="stretch" wrap gap={2}>
                {[0, 1, 2].map((channel) => (
                    <DawPluginChip
                        key={channel}
                        choice
                        active={patch.channel === channel}
                        tone="amber"
                        size="sm"
                        onClick={() => {
                            void commitGrinderChoice(deviceId, 'channel', channel);
                        }}
                    >
                        {['Clean', 'Crunch', 'Lead'][channel]}
                    </DawPluginChip>
                ))}
            </Row>
            <Row align="stretch" wrap gap={2}>
                {[
                    { key: 'bright', label: 'Bright', active: patch.bright },
                    { key: 'fat', label: 'Fat', active: patch.fat },
                ].map((item) => (
                    <DawPluginToggle
                        key={item.key}
                        pressed={item.active}
                        tone="cyan"
                        size="sm"
                        onClick={() => {
                            void commitGrinderChoice(deviceId, item.key, item.active ? 0 : 1);
                        }}
                    >
                        {item.label}
                    </DawPluginToggle>
                ))}
            </Row>
            <AmpTubeVoicing deviceId={deviceId} patch={patch} />
        </Stack>
    );
}

function AmpTubeVoicing({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <Grid cols={2} gap={2}>
            {POWER_TUBE_TYPES.map((tube, index) => (
                <DawPluginChip
                    key={tube}
                    choice
                    active={patch.powerTubeType === tube}
                    tone="peach"
                    size="sm"
                    shape="soft"
                    className="justify-start py-2 text-left text-compact"
                    onClick={() => {
                        void commitGrinderChoice(deviceId, 'powerTubeType', index);
                    }}
                >
                    {POWER_TUBE_LABELS[tube]}
                </DawPluginChip>
            ))}
            {RECTIFIER_TYPES.map((rectifier, index) => (
                <DawPluginChip
                    key={rectifier}
                    choice
                    active={patch.rectifierType === rectifier}
                    tone="cyan"
                    size="sm"
                    shape="soft"
                    className="justify-start py-2 text-left text-compact"
                    onClick={() => {
                        void commitGrinderChoice(deviceId, 'rectifierType', index);
                    }}
                >
                    {RECTIFIER_LABELS[rectifier]}
                </DawPluginChip>
            ))}
        </Grid>
    );
}

function AmpLineup({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <Grid gap={2} className="grinder-window min-w-0 p-3">
            <div className="text-dense uppercase tracking-[0.22em] text-[var(--color-accent-cyan)]">Amp lineup</div>
            <Grid gap={2} className="grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
                {AMP_MODELS.map((amp) => (
                    <Button
                        variant="bare"
                        size="bare"
                        key={amp.id}
                        type="button"
                        aria-pressed={patch.ampModel === amp.id}
                        className={`flex flex-col items-stretch gap-1 rounded-[18px] border px-3 py-2 text-left whitespace-normal transition-colors ${
                            patch.ampModel === amp.id ? 'border-white/18 bg-white/6' : 'border-white/8 bg-black/16'
                        }`}
                        onClick={() => {
                            void commitGrinderChoice(deviceId, 'ampModel', AMP_MODEL_IDS.indexOf(amp.id));
                        }}
                    >
                        <Row justify="between" gap={2}>
                            <span className="min-w-0 text-compact font-medium wrap-anywhere text-text-primary">
                                {amp.label}
                            </span>
                            {patch.ampModel === amp.id ? (
                                <Check aria-hidden="true" className="size-4 shrink-0 text-text-primary" />
                            ) : null}
                            <span className="size-2 shrink-0 rounded-full" style={{ background: amp.accent }} />
                        </Row>
                        <div className="text-dense uppercase tracking-[0.22em] text-text-primary">
                            {amp.family} · {amp.tubes}
                        </div>
                        <div className="text-xs text-text-primary">{amp.voicing}</div>
                    </Button>
                ))}
            </Grid>
        </Grid>
    );
}

export function GrinderAmpSection({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement {
    return (
        <>
            <div className="grid min-w-0 gap-3 @6xl/grinder:grid-cols-2 @6xl/grinder:items-start">
                <Row align="start" wrap gap={3}>
                    <AmpToneKnobs deviceId={deviceId} patch={patch} />
                    <AmpVoiceSwitches deviceId={deviceId} patch={patch} />
                </Row>
                <AmpLineup deviceId={deviceId} patch={patch} />
            </div>
            <ToneResponseStage deviceId={deviceId} patch={patch} />
        </>
    );
}
