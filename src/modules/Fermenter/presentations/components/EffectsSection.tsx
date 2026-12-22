/**
 * Effects section — visual-first design.
 * Each effect has an interactive visualization as the primary control surface,
 * with knobs for precise adjustment below.
 */
import { type ReactElement, useEffect, useRef, useState } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { CompressorCurve } from '#/components/daw/visualizers/CompressorCurve';
import { DelayTaps } from '#/components/daw/visualizers/DelayTaps';
import { DistortionCurve } from '#/components/daw/visualizers/DistortionCurve';
import { EQCurve } from '#/components/daw/visualizers/EQCurve';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

type EffectsSectionProps = {
    rotaryKnob?: RotaryKnobComponent;
    reverbType: number;
    reverbMix: number;
    reverbDecay: number;
    delayTime: number;
    delayFeedback: number;
    delayMix: number;
    chorusRate: number;
    chorusDepth: number;
    chorusMix: number;
    phaserRate: number;
    phaserDepth: number;
    phaserMix: number;
    distDrive: number;
    distTone: number;
    distMix: number;
    compThreshold: number;
    compRatio: number;
    compAttack: number;
    compRelease: number;
    compMix: number;
    stereoWidth: number;
    masterGain: number;
    eqLowFreq?: number;
    eqLowGain?: number;
    eqLowQ?: number;
    eqMidFreq?: number;
    eqMidGain?: number;
    eqMidQ?: number;
    eqHighFreq?: number;
    eqHighGain?: number;
    eqHighQ?: number;
    onParam: (key: string, value: number) => void;
};

type FxTab = 'dist' | 'comp' | 'reverb' | 'delay' | 'mod' | 'eq' | 'master';

const TAB_ITEMS: Array<{ id: FxTab; label: string; color: string }> = [
    { id: 'dist', label: 'Dist', color: 'var(--color-state-danger)' },
    { id: 'comp', label: 'Comp', color: 'var(--color-accent-lavender)' },
    { id: 'reverb', label: 'Reverb', color: 'var(--color-accent-mint)' },
    { id: 'delay', label: 'Delay', color: 'var(--color-accent-cyan)' },
    { id: 'mod', label: 'Chorus/Phaser', color: 'var(--color-accent-peach)' },
    { id: 'eq', label: 'EQ', color: 'var(--color-accent-cyan)' },
    { id: 'master', label: 'Master', color: '#fff' },
];

/**
 * The engine compressor's auto-makeup law (crates/daw-dsp/src/fermenter/effects.rs):
 * half the gain reduction a 0 dBFS signal would receive, applied as a boost. The
 * drawn curve must add the same amount or it understates the engine's output level.
 */
const compressorAutoMakeupDb = (threshold: number, ratio: number): number =>
    ratio > 1 ? ((1 - 1 / ratio) * -threshold) / 2 : 0;

type EffectsKnobProps = {
    value: number;
    onChange: (v: number) => void;
    label: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    paramId: string;
    rotaryKnob?: RotaryKnobComponent;
};

const RotaryKnobControl = ({
    value,
    onChange,
    label,
    min,
    max,
    step,
    defaultValue,
    paramId,
    rotaryKnob: Knob = RotaryKnob,
}: EffectsKnobProps): ReactElement => (
    <Knob
        paramId={paramId}
        value={value}
        onChange={onChange}
        min={min}
        max={max}
        step={step}
        defaultValue={defaultValue}
        size="lg"
        label={label}
        tone="sage"
    />
);

const DEFAULT_EQ_WIDTH = 420;

const EQ_PARAM_MAP: Record<string, string> = {
    'eq-low-gain': 'eqLowGain',
    'eq-low-freq': 'eqLowFreq',
    'eq-low-q': 'eqLowQ',
    'eq-mid-gain': 'eqMidGain',
    'eq-mid-freq': 'eqMidFreq',
    'eq-mid-q': 'eqMidQ',
    'eq-high-gain': 'eqHighGain',
    'eq-high-freq': 'eqHighFreq',
    'eq-high-q': 'eqHighQ',
};

type EqBandId = 'low' | 'mid' | 'high';

type EqPanelProps = {
    lowGain: number;
    lowFreq: number;
    lowQ: number;
    midGain: number;
    midFreq: number;
    midQ: number;
    highGain: number;
    highFreq: number;
    highQ: number;
    onParam: (key: string, value: number) => void;
};

const formatEqFreq = (hz: number): string => (hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`);

const formatEqGain = (gain: number): string => {
    if (Math.abs(gain) < 0.05) {
        return '0.0 dB';
    }
    return gain > 0 ? `+${gain.toFixed(1)} dB` : `${gain.toFixed(1)} dB`;
};

type EqBandRow = { id: EqBandId; label: string; color: string; freq: number; gain: number; q: number };

const EqBandReadout = ({ band, isActive }: { band: EqBandRow; isActive: boolean }): ReactElement => (
    <div
        data-testid={`eq-band-readout-${band.id}`}
        data-active={isActive ? 'true' : undefined}
        className={`rounded border px-2 py-1 ${isActive ? 'border-border bg-surface-raised' : 'border-border/40 bg-bg-well/60'}`}
    >
        <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
                <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: band.color }} />
                <span className="text-[11px] font-medium text-muted-foreground">{band.label}</span>
            </div>
            <span className="text-[11px] font-mono tabular-nums text-foreground">{formatEqGain(band.gain)}</span>
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-muted-foreground">
            <span className="text-foreground">{formatEqFreq(band.freq)}</span>
            <span>{`Q ${band.q.toFixed(1)}`}</span>
        </div>
    </div>
);

const EqPanel = ({
    lowGain,
    lowFreq,
    lowQ,
    midGain,
    midFreq,
    midQ,
    highGain,
    highFreq,
    highQ,
    onParam,
}: EqPanelProps): ReactElement => {
    const graphRef = useRef<HTMLDivElement>(null);
    const [graphWidth, setGraphWidth] = useState(DEFAULT_EQ_WIDTH);
    const [activeBand, setActiveBand] = useState<EqBandId | null>(null);

    useEffect(() => {
        const graph = graphRef.current;
        if (!graph) {
            return undefined;
        }
        const observer = new ResizeObserver(([entry]) => {
            const width = Math.floor(entry?.contentRect.width ?? 0);
            if (width > 0) {
                setGraphWidth(width);
            }
        });
        observer.observe(graph);
        return () => observer.disconnect();
    }, []);

    const bandRows: EqBandRow[] = [
        { id: 'low', label: 'Low', color: 'var(--color-accent-orange)', freq: lowFreq, gain: lowGain, q: lowQ },
        { id: 'mid', label: 'Mid', color: 'var(--color-accent-cyan)', freq: midFreq, gain: midGain, q: midQ },
        { id: 'high', label: 'High', color: 'var(--color-accent-lavender)', freq: highFreq, gain: highGain, q: highQ },
    ];

    return (
        <div className="flex w-full flex-wrap items-start gap-3">
            <div ref={graphRef} className="min-w-[260px] flex-1 overflow-hidden rounded-md">
                <EQCurve
                    lowGain={lowGain}
                    lowFreq={lowFreq}
                    lowQ={lowQ}
                    midGain={midGain}
                    midFreq={midFreq}
                    midQ={midQ}
                    highGain={highGain}
                    highFreq={highFreq}
                    highQ={highQ}
                    width={graphWidth}
                    height={140}
                    onActiveBandChange={setActiveBand}
                    onParamChange={(id, v) => {
                        const key = EQ_PARAM_MAP[id];
                        if (key) {
                            onParam(key, v);
                        }
                    }}
                />
            </div>
            <div className="flex w-[172px] shrink-0 flex-col gap-1.5">
                {bandRows.map((band) => (
                    <EqBandReadout key={band.id} band={band} isActive={activeBand === band.id} />
                ))}
            </div>
        </div>
    );
};

export const EffectsSection = (props: EffectsSectionProps): ReactElement => {
    const { onParam, rotaryKnob } = props;
    const Knob = rotaryKnob ?? RotaryKnob;
    const [activeTab, setActiveTab] = useState<FxTab>('dist');

    const renderContent = (): ReactElement => {
        switch (activeTab) {
            case 'dist':
                return (
                    <Row align="start" wrap gap={4}>
                        <DistortionCurve
                            drive={props.distDrive}
                            tone={props.distTone}
                            mix={props.distMix}
                            width={200}
                            height={120}
                            onParamChange={(id, v) => {
                                if (id === 'dist-drive') {
                                    onParam('distDrive', v);
                                } else if (id === 'dist-tone') {
                                    onParam('distTone', v);
                                } else if (id === 'dist-mix') {
                                    onParam('distMix', v);
                                }
                            }}
                        />
                        <Row align="stretch" gap={2}>
                            <RotaryKnobControl
                                rotaryKnob={rotaryKnob}
                                paramId="distMix"
                                value={props.distMix}
                                onChange={(v) => onParam('distMix', v)}
                                label="Mix"
                                min={0}
                                max={1}
                                step={0.01}
                                defaultValue={0}
                            />
                            <RotaryKnobControl
                                rotaryKnob={rotaryKnob}
                                paramId="distDrive"
                                value={props.distDrive}
                                onChange={(v) => onParam('distDrive', v)}
                                label="Drive"
                                min={0}
                                max={10}
                                step={0.1}
                                defaultValue={0}
                            />
                            <RotaryKnobControl
                                rotaryKnob={rotaryKnob}
                                paramId="distTone"
                                value={props.distTone}
                                onChange={(v) => onParam('distTone', v)}
                                label="Tone"
                                min={0}
                                max={1}
                                step={0.01}
                                defaultValue={0.5}
                            />
                        </Row>
                    </Row>
                );
            case 'comp':
                return (
                    <Row align="start" wrap gap={4}>
                        <CompressorCurve
                            threshold={props.compThreshold}
                            ratio={props.compRatio}
                            knee={6}
                            makeup={compressorAutoMakeupDb(props.compThreshold, props.compRatio)}
                            width={200}
                            height={120}
                            onParamChange={(id, v) => {
                                if (id === 'comp-threshold') {
                                    onParam('compThreshold', v);
                                } else if (id === 'comp-ratio') {
                                    onParam('compRatio', v);
                                }
                            }}
                        />
                        <Row align="stretch" wrap gap={2} className="max-w-[200px]">
                            <RotaryKnobControl
                                rotaryKnob={rotaryKnob}
                                paramId="compMix"
                                value={props.compMix}
                                onChange={(v) => onParam('compMix', v)}
                                label="Mix"
                                min={0}
                                max={1}
                                step={0.01}
                                defaultValue={0}
                            />
                            <RotaryKnobControl
                                rotaryKnob={rotaryKnob}
                                paramId="compThreshold"
                                value={props.compThreshold}
                                onChange={(v) => onParam('compThreshold', v)}
                                label="Thresh"
                                min={-60}
                                max={0}
                                step={1}
                                defaultValue={-20}
                            />
                            <RotaryKnobControl
                                rotaryKnob={rotaryKnob}
                                paramId="compRatio"
                                value={props.compRatio}
                                onChange={(v) => onParam('compRatio', v)}
                                label="Ratio"
                                min={1}
                                max={20}
                                step={0.5}
                                defaultValue={4}
                            />
                            <RotaryKnobControl
                                rotaryKnob={rotaryKnob}
                                paramId="compAttack"
                                value={props.compAttack}
                                onChange={(v) => onParam('compAttack', v)}
                                label="Attack"
                                min={0.1}
                                max={100}
                                step={0.1}
                                defaultValue={10}
                            />
                            <RotaryKnobControl
                                rotaryKnob={rotaryKnob}
                                paramId="compRelease"
                                value={props.compRelease}
                                onChange={(v) => onParam('compRelease', v)}
                                label="Release"
                                min={10}
                                max={1000}
                                step={1}
                                defaultValue={100}
                            />
                        </Row>
                    </Row>
                );
            case 'reverb':
                return (
                    <Row align="stretch" wrap gap={3}>
                        <RotaryKnobControl
                            rotaryKnob={rotaryKnob}
                            paramId="reverbMix"
                            value={props.reverbMix}
                            onChange={(v) => onParam('reverbMix', v)}
                            label="Mix"
                            min={0}
                            max={1}
                            step={0.01}
                            defaultValue={0.2}
                        />
                        <RotaryKnobControl
                            rotaryKnob={rotaryKnob}
                            paramId="reverbDecay"
                            value={props.reverbDecay}
                            onChange={(v) => onParam('reverbDecay', v)}
                            label="Decay"
                            min={0}
                            max={0.99}
                            step={0.01}
                            defaultValue={0.5}
                        />
                        <Row align="end" gap={0.5} className="pb-4">
                            {['Plate', 'FDN'].map((name, i) => (
                                <Button
                                    variant="bare"
                                    size="bare"
                                    key={name}
                                    type="button"
                                    className={`px-1.5 py-0.5 rounded text-[7px] font-medium transition-colors ${Math.round(props.reverbType) === i ? 'bg-[var(--color-accent-mint)]/80 text-white' : 'text-muted-foreground/50 hover:text-foreground'}`}
                                    onClick={() => onParam('reverbType', i)}
                                >
                                    {name}
                                </Button>
                            ))}
                        </Row>
                    </Row>
                );
            case 'delay':
                return (
                    <Row align="start" wrap gap={4}>
                        <DelayTaps
                            time={props.delayTime}
                            feedback={props.delayFeedback}
                            mix={props.delayMix}
                            width={200}
                            height={100}
                            onParamChange={(id, v) => {
                                if (id === 'delay-time') {
                                    onParam('delayTime', v);
                                } else if (id === 'delay-feedback') {
                                    onParam('delayFeedback', v);
                                } else if (id === 'delay-mix') {
                                    onParam('delayMix', v);
                                }
                            }}
                        />
                        <Row align="stretch" gap={2}>
                            <RotaryKnobControl
                                rotaryKnob={rotaryKnob}
                                paramId="delayMix"
                                value={props.delayMix}
                                onChange={(v) => onParam('delayMix', v)}
                                label="Mix"
                                min={0}
                                max={1}
                                step={0.01}
                                defaultValue={0}
                            />
                            <RotaryKnobControl
                                rotaryKnob={rotaryKnob}
                                paramId="delayTime"
                                value={props.delayTime}
                                onChange={(v) => onParam('delayTime', v)}
                                label="Time"
                                min={10}
                                max={2000}
                                step={1}
                                defaultValue={375}
                            />
                            <RotaryKnobControl
                                rotaryKnob={rotaryKnob}
                                paramId="delayFeedback"
                                value={props.delayFeedback}
                                onChange={(v) => onParam('delayFeedback', v)}
                                label="Feedback"
                                min={0}
                                max={0.95}
                                step={0.01}
                                defaultValue={0.35}
                            />
                        </Row>
                    </Row>
                );
            case 'mod':
                return (
                    <Row align="stretch" wrap gap={6}>
                        <Stack gap={1}>
                            <div className="text-[9px] text-muted-foreground/70 font-medium">Chorus</div>
                            <Row align="stretch" gap={2}>
                                <RotaryKnobControl
                                    rotaryKnob={rotaryKnob}
                                    paramId="chorusMix"
                                    value={props.chorusMix}
                                    onChange={(v) => onParam('chorusMix', v)}
                                    label="Chorus Mix"
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    defaultValue={0}
                                />
                                <RotaryKnobControl
                                    rotaryKnob={rotaryKnob}
                                    paramId="chorusRate"
                                    value={props.chorusRate}
                                    onChange={(v) => onParam('chorusRate', v)}
                                    label="Chorus Rate"
                                    min={0.1}
                                    max={5}
                                    step={0.1}
                                    defaultValue={1.2}
                                />
                                <RotaryKnobControl
                                    rotaryKnob={rotaryKnob}
                                    paramId="chorusDepth"
                                    value={props.chorusDepth}
                                    onChange={(v) => onParam('chorusDepth', v)}
                                    label="Chorus Depth"
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    defaultValue={0.4}
                                />
                            </Row>
                        </Stack>
                        <Stack gap={1}>
                            <div className="text-[9px] text-muted-foreground/70 font-medium">Phaser</div>
                            <Row align="stretch" gap={2}>
                                <RotaryKnobControl
                                    rotaryKnob={rotaryKnob}
                                    paramId="phaserMix"
                                    value={props.phaserMix}
                                    onChange={(v) => onParam('phaserMix', v)}
                                    label="Phaser Mix"
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    defaultValue={0}
                                />
                                <RotaryKnobControl
                                    rotaryKnob={rotaryKnob}
                                    paramId="phaserRate"
                                    value={props.phaserRate}
                                    onChange={(v) => onParam('phaserRate', v)}
                                    label="Phaser Rate"
                                    min={0.1}
                                    max={5}
                                    step={0.1}
                                    defaultValue={0.5}
                                />
                                <RotaryKnobControl
                                    rotaryKnob={rotaryKnob}
                                    paramId="phaserDepth"
                                    value={props.phaserDepth}
                                    onChange={(v) => onParam('phaserDepth', v)}
                                    label="Phaser Depth"
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    defaultValue={0.5}
                                />
                            </Row>
                        </Stack>
                    </Row>
                );
            case 'eq':
                return (
                    <EqPanel
                        lowGain={props.eqLowGain ?? 0}
                        lowFreq={props.eqLowFreq ?? 100}
                        lowQ={props.eqLowQ ?? 1}
                        midGain={props.eqMidGain ?? 0}
                        midFreq={props.eqMidFreq ?? 1000}
                        midQ={props.eqMidQ ?? 1}
                        highGain={props.eqHighGain ?? 0}
                        highFreq={props.eqHighFreq ?? 8000}
                        highQ={props.eqHighQ ?? 1}
                        onParam={onParam}
                    />
                );
            case 'master':
                return (
                    <Row align="end" gap={4}>
                        <Stack align="center" gap={1}>
                            <Knob
                                paramId="stereoWidth"
                                value={props.stereoWidth}
                                onChange={(v) => onParam('stereoWidth', v)}
                                min={0}
                                max={2}
                                step={0.01}
                                defaultValue={1}
                                size="xl"
                                tone="sage"
                            />
                            <span className="text-[9px] text-muted-foreground">Width</span>
                            <span className="text-[8px] text-muted-foreground/50 font-mono">
                                {props.stereoWidth < 0.01 ? 'Mono' : `${Math.round(props.stereoWidth * 100)}%`}
                            </span>
                        </Stack>
                        <Stack align="center" gap={1}>
                            <Knob
                                paramId="masterGain"
                                value={props.masterGain}
                                onChange={(v) => onParam('masterGain', v)}
                                min={0}
                                max={2}
                                step={0.01}
                                defaultValue={1}
                                size="xl"
                                tone="sage"
                            />
                            <span className="text-[9px] text-muted-foreground font-medium">Master</span>
                            <span className="text-[8px] text-muted-foreground/50 font-mono">
                                {(props.masterGain * 100).toFixed(0)}%
                            </span>
                        </Stack>
                    </Row>
                );
        }

        return <></>;
    };

    return (
        <Stack gap={2}>
            {/* FX sub-tabs */}
            <Row align="stretch" wrap gap={0.5}>
                {TAB_ITEMS.map(({ id, label, color }) => {
                    let tone: 'danger' | 'lavender' | 'mint' | 'cyan' | 'peach' | 'neutral' = 'neutral';
                    if (id === 'dist') {
                        tone = 'danger';
                    } else if (id === 'comp') {
                        tone = 'lavender';
                    } else if (id === 'reverb') {
                        tone = 'mint';
                    } else if (id === 'delay' || id === 'eq') {
                        tone = 'cyan';
                    } else if (id === 'mod') {
                        tone = 'peach';
                    }

                    return (
                        <DawPluginChip
                            key={id}
                            active={activeTab === id}
                            tone={tone}
                            size="xs"
                            style={activeTab === id && id === 'master' ? { backgroundColor: color } : undefined}
                            onClick={() => setActiveTab(id)}
                        >
                            {label}
                        </DawPluginChip>
                    );
                })}
            </Row>
            {/* Active effect content */}
            <div className="min-h-[140px]">{renderContent()}</div>
        </Stack>
    );
};
