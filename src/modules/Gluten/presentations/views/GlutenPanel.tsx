import { type ReactElement, type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { Flame, Radio, Sun, Zap } from 'lucide-react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginInsetCard } from '#/components/daw/DawPluginInsetCard';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawPluginMetricTile } from '#/components/daw/DawPluginMetricTile';
import { DawPluginReadoutList } from '#/components/daw/DawPluginReadoutList';
import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { GAIN_TRIM_DB } from '#/utils/audioLevelLaw';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import {
    OVERSAMPLING_FACTORS,
    SC_LPF_FREQ_RANGE,
    type GlutenPatch,
    type GlutenStyle,
    type GlutenTopology,
} from '../../models/GlutenPatch';
import {
    GLUTEN_TOPOLOGIES,
    GLUTEN_TOPOLOGY_LABELS,
    GLUTEN_TOPOLOGY_OWNED_CONTROLS,
    glutenCardNotice,
    glutenControlGate,
    glutenStageTwoOptionGate,
    type GlutenControlGate,
} from '../../models/GlutenTopologyGating';
import { glutenStore, getGlutenState, type GlutenState } from '../../stores/glutenStore';
import { hydrateGlutenPatchFromProject } from '../../useCases/glutenParamBridge/hydrateGlutenPatchFromProject';
import { loadGlutenPatchWithAudio } from '../../useCases/glutenParamBridge/loadGlutenPatchWithAudio';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GLUTEN_PRESETS } from '../../useCases/glutenPresets';
import { hydrateGlutenDisclosureFromProject } from '../../useCases/hydrateGlutenDisclosureFromProject';
import { selectGlutenFactoryPreset } from '../../useCases/selectGlutenFactoryPreset';
import { GlutenCurve } from '../components/GlutenCurve';
import { GrHistory } from '../components/GrHistory';
import { GrMeter } from '../components/GrMeter';
import { useGlutenMeters } from '../hooks/useGlutenMeters';

const TOPOLOGY_META: Record<
    GlutenTopology,
    {
        label: string;
        icon: typeof Zap;
        color: string;
        description: string;
        detail: string;
    }
> = {
    vca: {
        label: GLUTEN_TOPOLOGY_LABELS.vca,
        icon: Zap,
        color: 'var(--color-accent-lavender)',
        description: 'Clean glue and disciplined pull.',
        detail: 'Bus duty',
    },
    opto: {
        label: GLUTEN_TOPOLOGY_LABELS.opto,
        icon: Sun,
        color: 'var(--color-accent-mint)',
        description: 'Slow glow and easy leveling.',
        detail: 'Settle',
    },
    fet: {
        label: GLUTEN_TOPOLOGY_LABELS.fet,
        icon: Flame,
        color: 'var(--color-state-danger)',
        description: 'Fast grab with extra bark.',
        detail: 'Snap',
    },
    diode: {
        label: GLUTEN_TOPOLOGY_LABELS.diode,
        icon: Radio,
        color: 'var(--color-accent-lavender)',
        description: 'Dense, thick, and a little stern.',
        detail: 'Weight',
    },
};

const STYLE_META: Record<
    GlutenStyle,
    {
        label: string;
        description: string;
        detail: string;
    }
> = {
    glue: {
        label: 'Glue',
        description: 'Even-handed bus squeeze.',
        detail: 'Hold it together',
    },
    punch: {
        label: 'Punch',
        description: 'Faster grip and more poke.',
        detail: 'Grab the front',
    },
    smooth: {
        label: 'Smooth',
        description: 'Gentle leveling without fuss.',
        detail: 'Let it settle',
    },
    pump: {
        label: 'Pump',
        description: 'Longer release and audible motion.',
        detail: 'Lean into it',
    },
};

const STYLE_PATCHES: Record<GlutenStyle, Partial<GlutenPatch>> = {
    glue: {
        style: 'glue',
        topology: 'vca',
        threshold: -18,
        ratio: 4,
        attack: 10,
        release: 300,
        autoRelease: true,
        knee: 6,
        range: 15,
        mix: 1,
    },
    punch: {
        style: 'punch',
        topology: 'fet',
        threshold: -20,
        ratio: 8,
        attack: 0.2,
        release: 250,
        autoRelease: false,
        mix: 1,
    },
    smooth: {
        style: 'smooth',
        topology: 'opto',
        threshold: -25,
        ratio: 3,
        attack: 20,
        release: 500,
        autoRelease: true,
        mix: 1,
    },
    pump: {
        style: 'pump',
        topology: 'vca',
        threshold: -15,
        ratio: 4,
        attack: 0.5,
        release: 800,
        autoRelease: false,
        knee: 3,
        range: 20,
        mix: 1,
    },
};

const TOPOLOGIES: readonly GlutenTopology[] = GLUTEN_TOPOLOGIES;

/**
 * The printed label of each Character-card control, so a card notice can name
 * the ones it is reporting on.
 *
 * Keyed by the same patch keys `GLUTEN_TOPOLOGY_OWNED_CONTROLS` lists, and
 * asserted total against it in `glutenTopologyControlGating.spec.tsx` — a
 * control added to a Character block without a label here would drop silently
 * out of the notice.
 */
const CHARACTER_CONTROL_LABELS: Partial<Record<keyof GlutenPatch, string>> = {
    vcaCharacter: 'Color',
    vcaType: 'VCA type',
    feedForward: 'Feedback / Feed forward',
    limitMode: 'Compress / Limit',
    inputGain: 'Input',
    outputGain: 'Output',
    xfmrDrive: 'Xfmr',
    jfetK3: 'Odd',
    xfmrK2: 'Even',
    allButtons: 'All buttons',
    recovery: 'Recovery',
};
const STYLES: GlutenStyle[] = ['glue', 'punch', 'smooth', 'pump'];
const SECTIONS = ['Dynamics', 'Detector', 'Sidechain', 'Routing', 'Advanced', 'Presets'] as const;
type GlutenSection = (typeof SECTIONS)[number];

const CATEGORIES = ['all', ...new Set(GLUTEN_PRESETS.map((preset) => preset.category))];

function formatValue(value: number, unit?: string): string {
    if (!unit) {
        return `${value.toFixed(2)}`;
    }

    if (unit === 'dB') {
        return `${value > 0 ? '+' : ''}${value.toFixed(1)} dB`;
    }

    if (unit === ':1') {
        if (value >= 20) {
            return '∞:1';
        }
        return `${value.toFixed(1)}:1`;
    }

    if (unit === 'mix') {
        return `${Math.round(value * 100)}%`;
    }

    if (unit === 'link') {
        return `${Math.round(value * 100)}%`;
    }

    if (unit === 'ms') {
        if (value < 1) {
            return `${(value * 1000).toFixed(0)} µs`;
        }
        if (value >= 1000) {
            return `${(value / 1000).toFixed(2)} s`;
        }
        return `${value.toFixed(0)} ms`;
    }

    if (unit === 'Hz') {
        if (value >= 1000) {
            return `${(value / 1000).toFixed(1)} kHz`;
        }
        return `${value.toFixed(0)} Hz`;
    }

    return `${value.toFixed(2)} ${unit}`;
}

function normalize(value: number, min: number, max: number): number {
    return Math.max(0, Math.min(1, (value - min) / (max - min)));
}

type GlutenControlRange = {
    min: number;
    max: number;
};

function glutenRatioRange(topology: GlutenTopology): GlutenControlRange {
    if (topology === 'diode') {
        return { min: 1.5, max: 6 };
    }
    return { min: 1, max: 20 };
}

function glutenAttackRange(topology: GlutenTopology): GlutenControlRange {
    if (topology === 'diode') {
        return { min: 0.5, max: 30 };
    }
    if (topology === 'fet') {
        return { min: 0.02, max: 2 };
    }
    return { min: 0.02, max: 250 };
}

function clampToRange(value: number, range: GlutenControlRange): number {
    return Math.max(range.min, Math.min(range.max, value));
}

function describePreset(patch: GlutenPatch): string {
    const topologyLabel = TOPOLOGY_META[patch.topology].label;
    return `${topologyLabel} · ${formatValue(patch.ratio, ':1')} · ${formatValue(patch.threshold, 'dB')}`;
}

function buildStylePatch(style: GlutenStyle, patch: GlutenPatch): GlutenPatch {
    return {
        ...patch,
        ...STYLE_PATCHES[style],
        style,
    };
}

const LensBar = ({
    label,
    value,
    accentColor,
}: {
    label: string;
    value: number;
    accentColor: string;
}): ReactElement => (
    <Stack gap={1}>
        <Row justify="between" gap={2} className="text-caption text-muted-foreground">
            <span>{label}</span>
            <span className="font-mono text-micro text-foreground/80">{Math.round(value * 100)}%</span>
        </Row>
        <div className="h-1.5 rounded-full bg-white/6">
            <div
                className="h-full rounded-full"
                style={{ width: `${Math.round(value * 100)}%`, backgroundColor: accentColor }}
            />
        </div>
    </Stack>
);

const ControlCard = ({
    title,
    detail,
    children,
}: {
    title: string;
    detail?: string | null;
    children: ReactNode;
}): ReactElement => (
    <DawPluginSectionCard
        aria-label={title}
        className="gluten-window min-w-0"
        title={title}
        titleClassName="text-[var(--color-accent-lavender)]/68"
    >
        {detail ? <p className="wrap-anywhere text-compact leading-snug text-muted-foreground">{detail}</p> : null}
        {children}
    </DawPluginSectionCard>
);

/**
 * A chip that refuses its write while no live stage can hear the parameter
 * behind it.
 *
 * `aria-disabled` rather than the `disabled` attribute, following the Dutch
 * Oven's `GatedChip`: a chip disabled here is always carrying a `title` that
 * explains itself, and the HTML attribute would take it out of the tab order
 * and out of a screen reader's reach — leaving a keyboard user with a control
 * that is dead *and* silent about why. The click handler is guarded rather than
 * removed so the refusal is this component's behaviour and cannot be lost by a
 * caller spelling a prop differently.
 *
 * `gate` is required rather than optional so a new chip cannot be added without
 * its author deciding what it does on each topology.
 */
const ToggleChip = ({
    label,
    active,
    accentColor,
    onClick,
    gate,
}: {
    label: string;
    active: boolean;
    accentColor: string;
    onClick: () => void;
    gate: GlutenControlGate;
}): ReactElement => (
    <DawPluginChip
        active={active}
        tone="neutral"
        size="sm"
        style={active ? { borderColor: accentColor, color: accentColor } : undefined}
        aria-disabled={gate.isInert || undefined}
        title={gate.explanation ?? undefined}
        onClick={() => {
            if (gate.isInert) {
                return;
            }
            onClick();
        }}
    >
        {label}
    </DawPluginChip>
);

const Knob = ({
    deviceId,
    value,
    param,
    label,
    min,
    max,
    step,
    defaultValue,
    unit,
    gate,
    activeRange,
}: {
    deviceId: string;
    value: number;
    param: keyof GlutenPatch;
    label: string;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    unit?: string;
    gate: GlutenControlGate;
    /** Selected-engine travel; `min`/`max` remain the persisted parameter domain. */
    activeRange?: GlutenControlRange;
}): ReactElement => (
    <Stack align="center" gap={1}>
        <RotaryKnob
            value={value}
            onChange={(nextValue, isTransient) =>
                setGlutenParamWithAudio(deviceId, param, nextValue as GlutenPatch[typeof param], isTransient)
            }
            min={activeRange?.min ?? min}
            max={activeRange?.max ?? max}
            step={step}
            defaultValue={defaultValue}
            size="sm"
            tone="lavender"
            // The visible label is drawn in the sibling below, so the knob
            // carries none of its own — and `RotaryKnob` falls back to the
            // shared "Parameter control" name when given nothing, which is what
            // all eighteen knobs on this panel were called. Naming it here
            // leaves the layout untouched and makes the disabled ones
            // identifiable to anyone not reading the pixels.
            aria-label={label}
            disabled={gate.isInert}
            title={gate.explanation ?? undefined}
        />
        <div className="text-center">
            <div className="text-micro uppercase tracking-[0.2em] text-muted-foreground/60">{label}</div>
            <div className="font-mono text-caption text-foreground/85">{formatValue(value, unit)}</div>
        </div>
    </Stack>
);

const defaultGlutenInstances: Record<string, GlutenState> = {};
const defaultTrackState = { tracks: [], selectedTrackId: null, ghostClips: [] };

export const GlutenPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const allInstances = useStore(glutenStore, defaultGlutenInstances);
    const trackState = useStore(trackStore, defaultTrackState);
    const hasSessionState = allInstances[deviceId] !== undefined;
    const state: GlutenState = allInstances[deviceId] ?? getGlutenState(deviceId);
    // Meters live in their own per-device store: a ~60 Hz tick on this device
    // re-renders this panel's meter readouts without rebuilding the patch map,
    // and a tick on another open panel leaves this one untouched.
    const { grDb, inputDb, outputDb, crest, phaseCorr, latency } = useGlutenMeters(deviceId);
    const [section, setSection] = useState<GlutenSection>('Dynamics');
    const sectionId = useId();
    const workspaceRef = useRef<HTMLDivElement>(null);
    const sectionRef = useRef<HTMLElement>(null);
    const [search, setSearch] = useState('');
    const [category, setCategory] = useState('all');

    const projectDevice = trackState.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
    const projectParameterValues = projectDevice?.parameterValues;
    const projectDeviceState = projectDevice?.deviceState;

    useEffect(() => {
        hydrateGlutenPatchFromProject(deviceId);
    }, [deviceId, projectParameterValues]);

    // A project restore can clear the session instance without changing absent metadata.
    useEffect(() => {
        hydrateGlutenDisclosureFromProject(deviceId);
    }, [deviceId, projectDeviceState, hasSessionState]);

    const { patch } = state;
    const currentPatch = patch;

    const searchTerm = search.trim().toLowerCase();
    const filteredPresets = GLUTEN_PRESETS.filter((preset) => {
        const matchesCategory = category === 'all' ? true : preset.category === category;
        const matchesSearch =
            searchTerm.length === 0 ? true : `${preset.name} ${preset.category}`.toLowerCase().includes(searchTerm);
        return matchesCategory && matchesSearch;
    });

    const topologyMeta = TOPOLOGY_META[currentPatch.topology];
    const accentColor = topologyMeta.color;
    const ratioRange = glutenRatioRange(currentPatch.topology);
    const attackRange = glutenAttackRange(currentPatch.topology);
    const effectiveRatio = clampToRange(currentPatch.ratio, ratioRange);
    const effectiveAttack = clampToRange(currentPatch.attack, attackRange);

    let phaseCorrStr = phaseCorr.toFixed(2);
    if (phaseCorr > 0.99) {
        phaseCorrStr = 'Mono';
    } else if (phaseCorr < -0.99) {
        phaseCorrStr = 'OOP';
    }

    function applyStyle(style: GlutenStyle): void {
        loadGlutenPatchWithAudio(deviceId, buildStylePatch(style, currentPatch));
    }

    /**
     * Whether anything now processing audio can hear this parameter.
     *
     * Every gated control on the panel asks, and the answer comes from
     * `GLUTEN_TOPOLOGY_GAPS` — one table, measured against the crate by
     * `crates/daw-dsp/tests/gluten_topology_param_reach.rs` and welded to the
     * Rust `set_param` arms by `glutenTopologyGating.spec.ts`. Nothing here
     * enumerates which controls are dead: the day a gap is closed in Rust its
     * row is deleted (the weld reds until it is) and the control comes back
     * with no edit to this file.
     */
    function gateFor(paramKey: keyof GlutenPatch, controlLabel: string): GlutenControlGate {
        return glutenControlGate({ patch: currentPatch, paramKey, controlLabel });
    }

    // The three OS chips are one control, so they share one gate rather than
    // resolving the same row three times and risking three different sentences.
    const oversamplingGate = gateFor(GLUTEN_PARAM_IDS.oversampling, 'Oversampling');
    // Likewise the three Thrust chips.
    const thrustGate = gateFor(GLUTEN_PARAM_IDS.thrust, 'Thrust');

    /**
     * Every topology whose Character controls are worth showing.
     *
     * The Character card used to render only `patch.topology`, which is a
     * stricter rule than the DSP's: `GlutenEngine` owns all four topology
     * structs and Stage two runs the second one on the first's output, so a
     * diode in stage two reads `recovery` — its *only* release control — and a
     * FET in stage two reads `input_gain`, measured at `4.18e-2` and `7.40e-1`
     * in `a_stage_two_topology_hears_its_own_character_controls`. Both were off
     * screen with no way to reach them, while the shared controls directly
     * above resolved against both stages correctly.
     *
     * Keyed on the *named* Stage-two topology rather than on
     * `glutenBlendStage`, which additionally requires `blendAmount > 0.001`.
     * Keying it on engagement mounted and unmounted four controls and the
     * card's scroll height as the user dragged the Stage 2 knob across the
     * threshold — a layout shift caused by a gesture still in progress, which
     * is the sharpest possible version of what disable-in-place exists to
     * prevent. The block stays; its controls gate `overridden` while Stage 2 is
     * at 0%.
     */
    const characterStages: GlutenTopology[] = [currentPatch.topology];
    if (currentPatch.blendTopology !== currentPatch.topology) {
        characterStages.push(currentPatch.blendTopology);
    }

    /**
     * One visible line per card, naming that card's refused controls and how to
     * get them back.
     *
     * `title` is the only channel a disabled control had, and it has no
     * keyboard trigger and no touch trigger — so a sighted keyboard user could
     * not read an explanation a screen-reader user hears in full. The gates are
     * resolved twice, here and at the control, which is free: resolution is a
     * pure table lookup.
     */
    function cardNotice(entries: readonly (readonly [keyof GlutenPatch, string])[]): string | null {
        return glutenCardNotice({
            labels: entries.map(([, label]) => label),
            gates: entries.map(([paramKey, label]) => gateFor(paramKey, label)),
        });
    }

    const compressorNotice = cardNotice([
        [GLUTEN_PARAM_IDS.threshold, 'Threshold'],
        [GLUTEN_PARAM_IDS.ratio, 'Ratio'],
        [GLUTEN_PARAM_IDS.knee, 'Knee'],
        [GLUTEN_PARAM_IDS.attack, 'Attack'],
        [GLUTEN_PARAM_IDS.release, 'Release'],
        [GLUTEN_PARAM_IDS.makeup, 'Makeup'],
        [GLUTEN_PARAM_IDS.mix, 'Mix'],
    ]);
    const dynamicsNotice = cardNotice([
        [GLUTEN_PARAM_IDS.amount, 'Amount'],
        [GLUTEN_PARAM_IDS.range, 'Range'],
        [GLUTEN_PARAM_IDS.autoRelease, 'Auto rel'],
        [GLUTEN_PARAM_IDS.autoMakeup, 'Auto gain'],
    ]);
    const monitorNotice = cardNotice([
        [GLUTEN_PARAM_IDS.lookahead, 'Look'],
        [GLUTEN_PARAM_IDS.oversampling, 'Oversampling'],
        [GLUTEN_PARAM_IDS.deltaListen, 'Delta'],
        [GLUTEN_PARAM_IDS.gainMatchBypass, 'Match'],
    ]);
    const sidechainNotice = cardNotice([
        [GLUTEN_PARAM_IDS.scHpfFreq, 'SC HPF'],
        [GLUTEN_PARAM_IDS.scLpfFreq, 'SC LPF'],
        [GLUTEN_PARAM_IDS.scEqFreq, 'SC EQ'],
        [GLUTEN_PARAM_IDS.scEqGain, 'EQ Gain'],
        [GLUTEN_PARAM_IDS.scEqQ, 'EQ Q'],
        [GLUTEN_PARAM_IDS.scHpfEnabled, 'HPF'],
        [GLUTEN_PARAM_IDS.scLpfEnabled, 'LPF'],
        [GLUTEN_PARAM_IDS.scEqEnabled, 'SC EQ toggle'],
    ]);
    const sourceNotice = cardNotice([[GLUTEN_PARAM_IDS.extSidechain, 'Ext SC']]);
    const routingNotice = cardNotice([[GLUTEN_PARAM_IDS.stereoLink, 'Link']]);
    const detectorNotice = cardNotice([[GLUTEN_PARAM_IDS.thrust, 'Thrust']]);
    const characterNotice = cardNotice(
        characterStages.flatMap((topology) =>
            GLUTEN_TOPOLOGY_OWNED_CONTROLS[topology].map(
                (paramKey) => [paramKey, CHARACTER_CONTROL_LABELS[paramKey] ?? String(paramKey)] as const
            )
        )
    );
    // The Stage-two chooser's refusal is per *option*, not per parameter, so its
    // notice is built from the option gates rather than through `cardNotice`.
    const stageAmountNotice = gateFor(GLUTEN_PARAM_IDS.blendAmount, 'Stage 2').explanation;
    const stageTwoNotice = glutenCardNotice({
        labels: TOPOLOGIES.map((topology) => TOPOLOGY_META[topology].label),
        gates: TOPOLOGIES.map((option) => glutenStageTwoOptionGate({ patch: currentPatch, option })),
    });

    /**
     * Which stage a Character block belongs to, shown only while two are live.
     *
     * With one stage the card's own title is unambiguous and a heading would be
     * noise; with two, an unlabelled second set of controls appearing under the
     * first is worse than not showing it at all.
     */
    function characterHeading(topology: GlutenTopology): ReactElement | null {
        if (characterStages.length < 2) {
            return null;
        }
        const role = topology === currentPatch.topology ? 'Primary' : 'Stage two';
        return (
            <div className="text-micro uppercase tracking-[0.26em] text-[var(--color-accent-lavender)]/68">
                {`${role} — ${TOPOLOGY_META[topology].label}`}
            </div>
        );
    }

    function selectSection(next: GlutenSection): void {
        setSection(next);
        const workspace = workspaceRef.current;
        const task = sectionRef.current;
        if (!workspace || !task) {
            return;
        }

        if (next === 'Dynamics') {
            workspace.scrollTop = 0;
            return;
        }

        const viewport = workspace.getBoundingClientRect();
        const sectionTop = task.getBoundingClientRect().top;
        if (sectionTop < viewport.top || sectionTop > viewport.bottom - 48) {
            workspace.scrollTop += sectionTop - viewport.top;
        }
    }

    function renderSection(): ReactElement {
        switch (section) {
            case 'Dynamics':
                return (
                    <Grid gap={3} className="@[43rem]:grid-cols-2">
                        <ControlCard title="Range and timing" detail={dynamicsNotice}>
                            <Grid gap={3} className="grid-cols-2">
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.amount}
                                    param={GLUTEN_PARAM_IDS.amount}
                                    label="Amount"
                                    min={0}
                                    max={100}
                                    step={1}
                                    defaultValue={50}
                                    gate={gateFor(GLUTEN_PARAM_IDS.amount, 'Amount')}
                                />
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.range}
                                    param={GLUTEN_PARAM_IDS.range}
                                    label="Range"
                                    min={0}
                                    max={60}
                                    step={1}
                                    defaultValue={15}
                                    unit="dB"
                                    gate={gateFor(GLUTEN_PARAM_IDS.range, 'Range')}
                                />
                            </Grid>
                            <Row wrap gap={1.5}>
                                <ToggleChip
                                    label="Auto rel"
                                    active={patch.autoRelease}
                                    accentColor={accentColor}
                                    gate={gateFor(GLUTEN_PARAM_IDS.autoRelease, 'Auto rel')}
                                    onClick={() =>
                                        setGlutenParamWithAudio(
                                            deviceId,
                                            GLUTEN_PARAM_IDS.autoRelease,
                                            !patch.autoRelease
                                        )
                                    }
                                />
                                <ToggleChip
                                    label="Auto gain"
                                    active={patch.autoMakeup}
                                    accentColor={accentColor}
                                    gate={gateFor(GLUTEN_PARAM_IDS.autoMakeup, 'Auto gain')}
                                    onClick={() =>
                                        setGlutenParamWithAudio(
                                            deviceId,
                                            GLUTEN_PARAM_IDS.autoMakeup,
                                            !patch.autoMakeup
                                        )
                                    }
                                />
                            </Row>
                        </ControlCard>
                        <ControlCard title="Stage two" detail={stageTwoNotice}>
                            <Row wrap gap={1.5}>
                                {TOPOLOGIES.map((topology) => {
                                    const active = patch.blendTopology === topology;
                                    return (
                                        <ToggleChip
                                            key={topology}
                                            label={TOPOLOGY_META[topology].label}
                                            active={active}
                                            accentColor={accentColor}
                                            gate={glutenStageTwoOptionGate({
                                                patch: currentPatch,
                                                option: topology,
                                            })}
                                            onClick={() =>
                                                setGlutenParamWithAudio(
                                                    deviceId,
                                                    GLUTEN_PARAM_IDS.blendTopology,
                                                    topology
                                                )
                                            }
                                        />
                                    );
                                })}
                            </Row>
                            {stageAmountNotice ? (
                                <p className="wrap-anywhere text-compact leading-snug text-muted-foreground">
                                    {stageAmountNotice}
                                </p>
                            ) : null}
                            <Row wrap gap={1.5}>
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.blendAmount}
                                    param={GLUTEN_PARAM_IDS.blendAmount}
                                    label="Stage 2"
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    defaultValue={0}
                                    unit="mix"
                                    gate={gateFor(GLUTEN_PARAM_IDS.blendAmount, 'Stage 2')}
                                />
                            </Row>
                        </ControlCard>
                    </Grid>
                );
            case 'Detector':
                return (
                    <Grid gap={3} className="@[43rem]:grid-cols-2">
                        <ControlCard title="Detector mode" detail={detectorNotice}>
                            <Row wrap gap={1.5}>
                                {(['rms', 'peak'] as const).map((mode) => {
                                    const active = patch.detection === mode;
                                    return (
                                        <DawPluginChip
                                            key={mode}
                                            active={active}
                                            tone="lavender"
                                            size="sm"
                                            onClick={() =>
                                                setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.detection, mode)
                                            }
                                        >
                                            {mode.toUpperCase()}
                                        </DawPluginChip>
                                    );
                                })}
                            </Row>
                            <Row wrap gap={1.5}>
                                {[0, 1, 2].map((thrust) => {
                                    const labels = ['Thrust off', 'Thrust med', 'Thrust loud'];
                                    const active = patch.thrust === thrust;
                                    return (
                                        <DawPluginChip
                                            key={thrust}
                                            active={active}
                                            tone="lavender"
                                            size="sm"
                                            aria-disabled={thrustGate.isInert || undefined}
                                            title={thrustGate.explanation ?? undefined}
                                            onClick={() => {
                                                if (thrustGate.isInert) {
                                                    return;
                                                }
                                                setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.thrust, thrust);
                                            }}
                                        >
                                            {labels[thrust]}
                                        </DawPluginChip>
                                    );
                                })}
                            </Row>
                        </ControlCard>
                        <ControlCard title="Detector lens">
                            <LensBar
                                label="Attack"
                                value={normalize(effectiveAttack, attackRange.min, attackRange.max)}
                                accentColor={accentColor}
                            />
                            <LensBar
                                label="Release"
                                value={normalize(patch.release, 25, 5000)}
                                accentColor={accentColor}
                            />
                            <LensBar label="Knee" value={normalize(patch.knee, 0, 30)} accentColor={accentColor} />
                        </ControlCard>
                    </Grid>
                );
            case 'Sidechain':
                return (
                    <Grid gap={3} className="@[43rem]:grid-cols-2">
                        <ControlCard title="Sidechain filters" detail={sidechainNotice}>
                            <Row wrap gap={1.5}>
                                <ToggleChip
                                    label="HPF"
                                    active={patch.scHpfEnabled}
                                    accentColor={accentColor}
                                    gate={gateFor(GLUTEN_PARAM_IDS.scHpfEnabled, 'HPF')}
                                    onClick={() =>
                                        setGlutenParamWithAudio(
                                            deviceId,
                                            GLUTEN_PARAM_IDS.scHpfEnabled,
                                            !patch.scHpfEnabled
                                        )
                                    }
                                />
                                <ToggleChip
                                    label="LPF"
                                    active={patch.scLpfEnabled}
                                    accentColor={accentColor}
                                    gate={gateFor(GLUTEN_PARAM_IDS.scLpfEnabled, 'LPF')}
                                    onClick={() =>
                                        setGlutenParamWithAudio(
                                            deviceId,
                                            GLUTEN_PARAM_IDS.scLpfEnabled,
                                            !patch.scLpfEnabled
                                        )
                                    }
                                />
                                <ToggleChip
                                    label="SC EQ"
                                    active={patch.scEqEnabled}
                                    accentColor={accentColor}
                                    gate={gateFor(GLUTEN_PARAM_IDS.scEqEnabled, 'SC EQ')}
                                    onClick={() =>
                                        setGlutenParamWithAudio(
                                            deviceId,
                                            GLUTEN_PARAM_IDS.scEqEnabled,
                                            !patch.scEqEnabled
                                        )
                                    }
                                />
                            </Row>
                            <Grid gap={3} className="grid-cols-3 @[64rem]:grid-cols-5">
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.scHpfFreq}
                                    param={GLUTEN_PARAM_IDS.scHpfFreq}
                                    label="SC HPF"
                                    min={20}
                                    max={500}
                                    step={1}
                                    defaultValue={80}
                                    unit="Hz"
                                    gate={gateFor(GLUTEN_PARAM_IDS.scHpfFreq, 'SC HPF')}
                                />
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.scLpfFreq}
                                    param={GLUTEN_PARAM_IDS.scLpfFreq}
                                    label="SC LPF"
                                    min={1000}
                                    max={MAX_AUDIBLE_FREQ_HZ}
                                    step={100}
                                    defaultValue={MAX_AUDIBLE_FREQ_HZ}
                                    unit="Hz"
                                    gate={gateFor(GLUTEN_PARAM_IDS.scLpfFreq, 'SC LPF')}
                                />
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.scEqFreq}
                                    param={GLUTEN_PARAM_IDS.scEqFreq}
                                    label="SC EQ"
                                    min={MIN_AUDIBLE_FREQ_HZ}
                                    max={MAX_AUDIBLE_FREQ_HZ}
                                    step={10}
                                    defaultValue={1000}
                                    unit="Hz"
                                    gate={gateFor(GLUTEN_PARAM_IDS.scEqFreq, 'SC EQ')}
                                />
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.scEqGain}
                                    param={GLUTEN_PARAM_IDS.scEqGain}
                                    label="EQ Gain"
                                    min={-18}
                                    max={18}
                                    step={0.5}
                                    defaultValue={0}
                                    unit="dB"
                                    gate={gateFor(GLUTEN_PARAM_IDS.scEqGain, 'EQ Gain')}
                                />
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.scEqQ}
                                    param={GLUTEN_PARAM_IDS.scEqQ}
                                    label="EQ Q"
                                    min={0.1}
                                    max={10}
                                    step={0.1}
                                    defaultValue={1}
                                    gate={gateFor(GLUTEN_PARAM_IDS.scEqQ, 'EQ Q')}
                                />
                            </Grid>
                        </ControlCard>
                        <ControlCard title="Sidechain source" detail={sourceNotice}>
                            <Row wrap gap={1.5}>
                                <ToggleChip
                                    label="Ext SC"
                                    active={patch.extSidechain}
                                    accentColor={accentColor}
                                    gate={gateFor(GLUTEN_PARAM_IDS.extSidechain, 'Ext SC')}
                                    onClick={() =>
                                        setGlutenParamWithAudio(
                                            deviceId,
                                            GLUTEN_PARAM_IDS.extSidechain,
                                            !patch.extSidechain
                                        )
                                    }
                                />
                            </Row>
                            <LensBar
                                label="HPF"
                                value={normalize(patch.scHpfFreq, 20, 500)}
                                accentColor={accentColor}
                            />
                            <LensBar
                                label="LPF"
                                value={normalize(patch.scLpfFreq, SC_LPF_FREQ_RANGE.min, SC_LPF_FREQ_RANGE.max)}
                                accentColor={accentColor}
                            />
                            <LensBar label="Link" value={patch.stereoLink} accentColor={accentColor} />
                        </ControlCard>
                    </Grid>
                );
            case 'Routing':
                return (
                    <ControlCard title="Stereo routing" detail={routingNotice}>
                        <Row wrap gap={1.5}>
                            {(['stereo', 'mid', 'side', 'dual-mono'] as const).map((mode) => {
                                const active = patch.stereoMode === mode;
                                return (
                                    <DawPluginChip
                                        key={mode}
                                        active={active}
                                        tone="lavender"
                                        size="sm"
                                        onClick={() =>
                                            setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.stereoMode, mode)
                                        }
                                    >
                                        {mode === 'dual-mono' ? 'Dual mono' : mode}
                                    </DawPluginChip>
                                );
                            })}
                        </Row>
                        <Row wrap gap={1.5}>
                            <Knob
                                deviceId={deviceId}
                                value={patch.stereoLink}
                                param={GLUTEN_PARAM_IDS.stereoLink}
                                label="Link"
                                min={0}
                                max={1}
                                step={0.01}
                                defaultValue={1}
                                unit="link"
                                gate={gateFor(GLUTEN_PARAM_IDS.stereoLink, 'Link')}
                            />
                        </Row>
                    </ControlCard>
                );
            case 'Advanced':
                return (
                    <Grid gap={3} className="@[43rem]:grid-cols-2">
                        <ControlCard title="Monitoring" detail={monitorNotice}>
                            <Row wrap gap={1.5}>
                                <ToggleChip
                                    label="Delta"
                                    active={patch.deltaListen}
                                    accentColor={accentColor}
                                    gate={gateFor(GLUTEN_PARAM_IDS.deltaListen, 'Delta')}
                                    onClick={() =>
                                        setGlutenParamWithAudio(
                                            deviceId,
                                            GLUTEN_PARAM_IDS.deltaListen,
                                            !patch.deltaListen
                                        )
                                    }
                                />
                                <ToggleChip
                                    label="Match"
                                    active={patch.gainMatchBypass}
                                    accentColor={accentColor}
                                    gate={gateFor(GLUTEN_PARAM_IDS.gainMatchBypass, 'Match')}
                                    onClick={() =>
                                        setGlutenParamWithAudio(
                                            deviceId,
                                            GLUTEN_PARAM_IDS.gainMatchBypass,
                                            !patch.gainMatchBypass
                                        )
                                    }
                                />
                            </Row>
                            <Row role="group" aria-label="Oversampling" wrap gap={1.5}>
                                <span className="text-micro uppercase tracking-[0.2em] text-muted-foreground">
                                    Oversampling
                                </span>
                                {OVERSAMPLING_FACTORS.map((factor) => {
                                    const active = patch.oversampling === factor;
                                    return (
                                        <DawPluginChip
                                            key={factor}
                                            active={active}
                                            tone="lavender"
                                            size="sm"
                                            aria-disabled={oversamplingGate.isInert || undefined}
                                            title={oversamplingGate.explanation ?? undefined}
                                            onClick={() => {
                                                if (oversamplingGate.isInert) {
                                                    return;
                                                }
                                                setGlutenParamWithAudio(
                                                    deviceId,
                                                    GLUTEN_PARAM_IDS.oversampling,
                                                    factor
                                                );
                                            }}
                                        >
                                            {`${factor}×`}
                                        </DawPluginChip>
                                    );
                                })}
                            </Row>
                            <Row wrap gap={1.5}>
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.lookahead}
                                    param={GLUTEN_PARAM_IDS.lookahead}
                                    label="Look"
                                    min={0}
                                    max={20}
                                    step={0.5}
                                    defaultValue={0}
                                    unit="ms"
                                    gate={gateFor(GLUTEN_PARAM_IDS.lookahead, 'Look')}
                                />
                            </Row>
                        </ControlCard>
                        <ControlCard title="Character" detail={characterNotice}>
                            {characterStages.includes('fet') ? (
                                <Stack gap={3}>
                                    {characterHeading('fet')}
                                    <Grid cols={3} gapX={2} gapY={3}>
                                        <Knob
                                            deviceId={deviceId}
                                            value={patch.inputGain}
                                            param={GLUTEN_PARAM_IDS.inputGain}
                                            label="Input"
                                            min={-12}
                                            max={24}
                                            step={0.5}
                                            defaultValue={0}
                                            unit="dB"
                                            gate={gateFor(GLUTEN_PARAM_IDS.inputGain, 'Input')}
                                        />
                                        <Knob
                                            deviceId={deviceId}
                                            value={patch.outputGain}
                                            param={GLUTEN_PARAM_IDS.outputGain}
                                            label="Output"
                                            min={GAIN_TRIM_DB.min}
                                            max={GAIN_TRIM_DB.max}
                                            step={0.5}
                                            defaultValue={0}
                                            unit="dB"
                                            gate={gateFor(GLUTEN_PARAM_IDS.outputGain, 'Output')}
                                        />
                                        <Knob
                                            deviceId={deviceId}
                                            value={patch.xfmrDrive}
                                            param={GLUTEN_PARAM_IDS.xfmrDrive}
                                            label="Xfmr"
                                            min={0}
                                            max={3}
                                            step={0.01}
                                            defaultValue={1.2}
                                            gate={gateFor(GLUTEN_PARAM_IDS.xfmrDrive, 'Xfmr')}
                                        />
                                        <Knob
                                            deviceId={deviceId}
                                            value={patch.jfetK3}
                                            param={GLUTEN_PARAM_IDS.jfetK3}
                                            label="Odd"
                                            min={0}
                                            max={0.5}
                                            step={0.01}
                                            defaultValue={0.15}
                                            gate={gateFor(GLUTEN_PARAM_IDS.jfetK3, 'Odd')}
                                        />
                                        <Knob
                                            deviceId={deviceId}
                                            value={patch.xfmrK2}
                                            param={GLUTEN_PARAM_IDS.xfmrK2}
                                            label="Even"
                                            min={0}
                                            max={0.3}
                                            step={0.01}
                                            defaultValue={0}
                                            gate={gateFor(GLUTEN_PARAM_IDS.xfmrK2, 'Even')}
                                        />
                                    </Grid>
                                    <ToggleChip
                                        label="All buttons"
                                        active={patch.allButtons}
                                        accentColor={accentColor}
                                        gate={gateFor(GLUTEN_PARAM_IDS.allButtons, 'All buttons')}
                                        onClick={() =>
                                            setGlutenParamWithAudio(
                                                deviceId,
                                                GLUTEN_PARAM_IDS.allButtons,
                                                !patch.allButtons
                                            )
                                        }
                                    />
                                </Stack>
                            ) : null}

                            {characterStages.includes('opto') ? (
                                <Stack gap={2}>
                                    {characterHeading('opto')}
                                    <Row wrap gap={1.5}>
                                        {[false, true].map((mode, index) => {
                                            const labels = ['Compress', 'Limit'];
                                            const active = patch.limitMode === mode;
                                            return (
                                                <ToggleChip
                                                    key={labels[index]}
                                                    label={labels[index] ?? ''}
                                                    active={active}
                                                    accentColor={accentColor}
                                                    gate={gateFor(GLUTEN_PARAM_IDS.limitMode, labels[index] ?? '')}
                                                    onClick={() =>
                                                        setGlutenParamWithAudio(
                                                            deviceId,
                                                            GLUTEN_PARAM_IDS.limitMode,
                                                            mode
                                                        )
                                                    }
                                                />
                                            );
                                        })}
                                    </Row>
                                </Stack>
                            ) : null}

                            {characterStages.includes('diode') ? (
                                <Stack gap={2}>
                                    {characterHeading('diode')}
                                    <Row wrap gap={1.5}>
                                        {[1, 2, 3, 4, 5].map((value) => {
                                            const active = patch.recovery === value;
                                            return (
                                                <ToggleChip
                                                    key={value}
                                                    label={`Recovery ${value}`}
                                                    active={active}
                                                    accentColor={accentColor}
                                                    gate={gateFor(GLUTEN_PARAM_IDS.recovery, `Recovery ${value}`)}
                                                    onClick={() =>
                                                        setGlutenParamWithAudio(
                                                            deviceId,
                                                            GLUTEN_PARAM_IDS.recovery,
                                                            value
                                                        )
                                                    }
                                                />
                                            );
                                        })}
                                    </Row>
                                    <p className="text-compact leading-snug text-muted-foreground">
                                        Fixed release times: 50, 100, 400, 800 and 1500 ms. Low positions let the level
                                        spring back between hits; high positions hold the reduction through the tail.
                                    </p>
                                </Stack>
                            ) : null}

                            {characterStages.includes('vca') ? (
                                <Stack gap={3}>
                                    {characterHeading('vca')}
                                    <Grid cols={2} gap={2}>
                                        <Knob
                                            deviceId={deviceId}
                                            value={patch.vcaCharacter}
                                            param={GLUTEN_PARAM_IDS.vcaCharacter}
                                            label="Color"
                                            min={0}
                                            max={0.02}
                                            step={0.001}
                                            defaultValue={0.003}
                                            gate={gateFor(GLUTEN_PARAM_IDS.vcaCharacter, 'Color')}
                                        />
                                        <Knob
                                            deviceId={deviceId}
                                            value={patch.vcaType}
                                            param={GLUTEN_PARAM_IDS.vcaType}
                                            label="VCA type"
                                            min={0}
                                            max={2}
                                            step={1}
                                            defaultValue={1}
                                            gate={gateFor(GLUTEN_PARAM_IDS.vcaType, 'VCA type')}
                                        />
                                    </Grid>
                                    <Row wrap gap={1.5}>
                                        {[false, true].map((mode, index) => {
                                            const labels = ['Feedback', 'Feed forward'];
                                            const active = patch.feedForward === mode;
                                            return (
                                                <ToggleChip
                                                    key={labels[index]}
                                                    label={labels[index] ?? ''}
                                                    active={active}
                                                    accentColor={accentColor}
                                                    gate={gateFor(GLUTEN_PARAM_IDS.feedForward, labels[index] ?? '')}
                                                    onClick={() =>
                                                        setGlutenParamWithAudio(
                                                            deviceId,
                                                            GLUTEN_PARAM_IDS.feedForward,
                                                            mode
                                                        )
                                                    }
                                                />
                                            );
                                        })}
                                    </Row>
                                </Stack>
                            ) : null}
                        </ControlCard>
                    </Grid>
                );
            case 'Presets':
                return (
                    <ControlCard title="Factory presets">
                        <Row wrap gap={2}>
                            <DawSearchInput
                                value={search}
                                onChange={setSearch}
                                placeholder="Search presets"
                                aria-label="Search Gluten presets"
                                className="w-auto flex-1"
                            />
                            <DawPluginLed tone="lavender">{filteredPresets.length} ready</DawPluginLed>
                        </Row>
                        <Row role="group" aria-label="Preset categories" wrap gap={1.5}>
                            {CATEGORIES.map((entry) => (
                                <DawPluginChip
                                    key={entry}
                                    active={category === entry}
                                    tone="lavender"
                                    size="sm"
                                    onClick={() => setCategory(entry)}
                                >
                                    {entry === 'all' ? 'All' : entry}
                                </DawPluginChip>
                            ))}
                        </Row>
                        {filteredPresets.length > 0 ? (
                            <Grid gap={2} className="@[32rem]:grid-cols-2 @[48rem]:grid-cols-3 @[64rem]:grid-cols-4">
                                {filteredPresets.map((preset) => {
                                    const active = preset.patch.name === patch.name;
                                    return (
                                        <Stack
                                            key={preset.id}
                                            as="button"
                                            type="button"
                                            align="start"
                                            gap={0.5}
                                            aria-pressed={active}
                                            className={
                                                active
                                                    ? 'gluten-window min-w-0 border-[var(--color-accent-lavender)]/60 px-3 py-2 text-left'
                                                    : 'gluten-window min-w-0 px-3 py-2 text-left hover:border-border-active'
                                            }
                                            onClick={() => {
                                                void selectGlutenFactoryPreset(deviceId, preset.id);
                                            }}
                                        >
                                            <Row justify="between" align="baseline" wrap gap={1} className="w-full">
                                                <span className="min-w-0 wrap-anywhere text-compact font-medium text-foreground">
                                                    {preset.name}
                                                </span>
                                                <span className="text-micro uppercase tracking-wide text-muted-foreground">
                                                    {preset.category}
                                                </span>
                                            </Row>
                                            <span className="wrap-anywhere text-dense text-muted-foreground">
                                                {describePreset(preset.patch)}
                                            </span>
                                        </Stack>
                                    );
                                })}
                            </Grid>
                        ) : (
                            <p className="text-compact text-muted-foreground">No presets match your search.</p>
                        )}
                    </ControlCard>
                );
        }
    }

    return (
        <div className="gluten-faceplate @container grid h-full min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] rounded-[26px]">
            <Row as="header" wrap justify="between" gap={2} className="border-b border-border-soft px-3 py-2">
                <output
                    className="min-w-0 wrap-anywhere text-dense font-semibold text-foreground"
                    aria-label="Current preset"
                >
                    {patch.name}
                </output>
                <Row
                    role="group"
                    aria-label="Gluten editor sections"
                    wrap
                    gap={1}
                    className="flex-auto basis-56 @[30rem]:justify-end"
                >
                    {SECTIONS.map((name) => (
                        <DawPluginChip
                            key={name}
                            tone="lavender"
                            caps={false}
                            active={section === name}
                            aria-controls={sectionId}
                            onClick={() => selectSection(name)}
                        >
                            {name}
                        </DawPluginChip>
                    ))}
                </Row>
            </Row>
            <div
                ref={workspaceRef}
                role="region"
                aria-label="Gluten workspace"
                tabIndex={0}
                className="min-h-0 min-w-0 overflow-y-auto overscroll-contain"
            >
                <Stack gap={3} className="p-3">
                    <Grid as="section" aria-label="Gluten dynamics overview" gap={3} className="@[43rem]:grid-cols-2">
                        <ControlCard title="Compressor controls" detail={compressorNotice}>
                            <Row role="group" aria-label="Primary topology" wrap gap={1.5}>
                                {TOPOLOGIES.map((topology) => {
                                    const meta = TOPOLOGY_META[topology];
                                    const Icon = meta.icon;
                                    const active = patch.topology === topology;
                                    return (
                                        <DawPluginChip
                                            key={topology}
                                            active={active}
                                            tone="lavender"
                                            caps={false}
                                            className="gap-1.5"
                                            title={meta.detail}
                                            onClick={() =>
                                                setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.topology, topology)
                                            }
                                        >
                                            <Icon
                                                aria-hidden="true"
                                                className="size-3.5"
                                                style={{ color: meta.color }}
                                            />
                                            {meta.label}
                                        </DawPluginChip>
                                    );
                                })}
                            </Row>
                            <Row role="group" aria-label="Compressor style" wrap gap={1.5}>
                                {STYLES.map((style) => {
                                    const active = patch.style === style;
                                    return (
                                        <DawPluginChip
                                            key={style}
                                            active={active}
                                            tone="lavender"
                                            size="sm"
                                            onClick={() => applyStyle(style)}
                                        >
                                            {STYLE_META[style].label}
                                        </DawPluginChip>
                                    );
                                })}
                            </Row>
                            <Grid gap={3} className="grid-cols-3 @[30rem]:grid-cols-4">
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.threshold}
                                    param={GLUTEN_PARAM_IDS.threshold}
                                    label="Threshold"
                                    min={-60}
                                    max={0}
                                    step={0.5}
                                    defaultValue={-18}
                                    unit="dB"
                                    gate={gateFor(GLUTEN_PARAM_IDS.threshold, 'Threshold')}
                                />
                                <Knob
                                    deviceId={deviceId}
                                    value={effectiveRatio}
                                    param={GLUTEN_PARAM_IDS.ratio}
                                    label="Ratio"
                                    min={1}
                                    max={20}
                                    step={0.5}
                                    defaultValue={clampToRange(4, ratioRange)}
                                    unit=":1"
                                    gate={gateFor(GLUTEN_PARAM_IDS.ratio, 'Ratio')}
                                    activeRange={ratioRange}
                                />
                                <Knob
                                    deviceId={deviceId}
                                    value={effectiveAttack}
                                    param={GLUTEN_PARAM_IDS.attack}
                                    label="Attack"
                                    min={0.02}
                                    max={250}
                                    step={0.1}
                                    defaultValue={clampToRange(10, attackRange)}
                                    unit="ms"
                                    gate={gateFor(GLUTEN_PARAM_IDS.attack, 'Attack')}
                                    activeRange={attackRange}
                                />
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.release}
                                    param={GLUTEN_PARAM_IDS.release}
                                    label="Release"
                                    min={25}
                                    max={5000}
                                    step={1}
                                    defaultValue={300}
                                    unit="ms"
                                    gate={gateFor(GLUTEN_PARAM_IDS.release, 'Release')}
                                />
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.knee}
                                    param={GLUTEN_PARAM_IDS.knee}
                                    label="Knee"
                                    min={0}
                                    max={30}
                                    step={0.5}
                                    defaultValue={6}
                                    unit="dB"
                                    gate={gateFor(GLUTEN_PARAM_IDS.knee, 'Knee')}
                                />
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.makeup}
                                    param={GLUTEN_PARAM_IDS.makeup}
                                    label="Makeup"
                                    min={-12}
                                    max={24}
                                    step={0.5}
                                    defaultValue={0}
                                    unit="dB"
                                    gate={gateFor(GLUTEN_PARAM_IDS.makeup, 'Makeup')}
                                />
                                <Knob
                                    deviceId={deviceId}
                                    value={patch.mix}
                                    param={GLUTEN_PARAM_IDS.mix}
                                    label="Mix"
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    defaultValue={1}
                                    unit="mix"
                                    gate={gateFor(GLUTEN_PARAM_IDS.mix, 'Mix')}
                                />
                            </Grid>
                        </ControlCard>
                        <ControlCard title="Signal">
                            <Grid gap={3} className="grid-cols-2 @[30rem]:grid-cols-4">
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
                                    value={phaseCorrStr}
                                    detail="Stereo correlation"
                                />
                                <DawPluginMetricTile
                                    compact
                                    className="gluten-window"
                                    label="Latency"
                                    value={`${latency} smp`}
                                    detail="Lookahead cost"
                                />
                            </Grid>
                            <Grid gap={3} className="grid-cols-[minmax(0,1fr)_3.375rem]">
                                <Stack gap={2} className="min-w-0">
                                    <GlutenCurve
                                        threshold={patch.threshold}
                                        ratio={effectiveRatio}
                                        knee={patch.knee}
                                        makeup={patch.makeup}
                                        grDb={grDb}
                                        inputDb={inputDb}
                                        width={420}
                                        height={150}
                                        onThresholdChange={(value, isTransient) =>
                                            setGlutenParamWithAudio(
                                                deviceId,
                                                GLUTEN_PARAM_IDS.threshold,
                                                value,
                                                isTransient
                                            )
                                        }
                                        accentColor={accentColor}
                                    />
                                    <GrHistory grDb={grDb} width={420} height={34} accentColor={accentColor} />
                                </Stack>
                                <GrMeter
                                    grDb={grDb}
                                    width={54}
                                    height={192}
                                    fillHeight
                                    accentColor={accentColor}
                                    label={`${patch.name} gain reduction meter`}
                                />
                            </Grid>
                            <DawPluginInsetCard
                                className="gluten-window min-w-0"
                                title="Quick read"
                                titleClassName="text-foreground"
                                actions={<DawPluginLed tone="lavender">{topologyMeta.detail}</DawPluginLed>}
                            >
                                <DawPluginReadoutList density="tight">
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
                                    <DawReadoutRow
                                        label="Mode"
                                        value={patch.detection.toUpperCase()}
                                        valueClassName="wrap-anywhere text-foreground/85"
                                    />
                                    <DawReadoutRow
                                        label="Story"
                                        value={STYLE_META[patch.style].detail}
                                        valueClassName="wrap-anywhere text-foreground/85"
                                    />
                                </DawPluginReadoutList>
                            </DawPluginInsetCard>
                        </ControlCard>
                    </Grid>
                    <section id={sectionId} ref={sectionRef} aria-label={section}>
                        {renderSection()}
                    </section>
                </Stack>
            </div>
        </div>
    );
};
