import { Flame, Radio, Sun, Zap } from 'lucide-react';

import { type GlutenPatch, type GlutenStyle, type GlutenTopology } from '../../models/GlutenPatch';
import { GLUTEN_TOPOLOGIES, GLUTEN_TOPOLOGY_LABELS } from '../../models/GlutenTopologyGating';
import { GLUTEN_PRESETS } from '../../useCases/glutenPresets';

export const TOPOLOGY_META: Record<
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

export const STYLE_META: Record<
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

export const STYLE_PATCHES: Record<GlutenStyle, Partial<GlutenPatch>> = {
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

export const TOPOLOGIES: readonly GlutenTopology[] = GLUTEN_TOPOLOGIES;

/**
 * The printed label of each Character-card control, so a card notice can name
 * the ones it is reporting on.
 *
 * Keyed by the same patch keys `GLUTEN_TOPOLOGY_OWNED_CONTROLS` lists, and
 * asserted total against it in `glutenTopologyControlGating.spec.tsx` — a
 * control added to a Character block without a label here would drop silently
 * out of the notice.
 */
export const CHARACTER_CONTROL_LABELS: Partial<Record<keyof GlutenPatch, string>> = {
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

export const STYLES: GlutenStyle[] = ['glue', 'punch', 'smooth', 'pump'];
export const SECTIONS = ['Dynamics', 'Detector', 'Sidechain', 'Routing', 'Advanced', 'Presets'] as const;
export type GlutenSection = (typeof SECTIONS)[number];

export const CATEGORIES = ['all', ...new Set(GLUTEN_PRESETS.map((preset) => preset.category))];

function formatMilliseconds(value: number): string {
    if (value < 1) {
        return `${(value * 1000).toFixed(0)} µs`;
    }
    if (value >= 1000) {
        return `${(value / 1000).toFixed(2)} s`;
    }
    return `${value.toFixed(0)} ms`;
}

function formatHertz(value: number): string {
    if (value >= 1000) {
        return `${(value / 1000).toFixed(1)} kHz`;
    }
    return `${value.toFixed(0)} Hz`;
}

export function formatValue(value: number, unit?: string): string {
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
        return formatMilliseconds(value);
    }

    if (unit === 'Hz') {
        return formatHertz(value);
    }

    return `${value.toFixed(2)} ${unit}`;
}

export function normalize(value: number, min: number, max: number): number {
    return Math.max(0, Math.min(1, (value - min) / (max - min)));
}

export type GlutenControlRange = {
    min: number;
    max: number;
};

export function glutenRatioRange(topology: GlutenTopology): GlutenControlRange {
    if (topology === 'diode') {
        return { min: 1.5, max: 6 };
    }
    return { min: 1, max: 20 };
}

export function glutenAttackRange(topology: GlutenTopology): GlutenControlRange {
    if (topology === 'diode') {
        return { min: 0.5, max: 30 };
    }
    if (topology === 'fet') {
        return { min: 0.02, max: 2 };
    }
    return { min: 0.02, max: 250 };
}

export function clampToRange(value: number, range: GlutenControlRange): number {
    return Math.max(range.min, Math.min(range.max, value));
}

export function describePreset(patch: GlutenPatch): string {
    const topologyLabel = TOPOLOGY_META[patch.topology].label;
    return `${topologyLabel} · ${formatValue(patch.ratio, ':1')} · ${formatValue(patch.threshold, 'dB')}`;
}

export function buildStylePatch(style: GlutenStyle, patch: GlutenPatch): GlutenPatch {
    return {
        ...patch,
        ...STYLE_PATCHES[style],
        style,
    };
}

export function formatPhaseCorr(phaseCorr: number): string {
    if (phaseCorr > 0.99) {
        return 'Mono';
    }
    if (phaseCorr < -0.99) {
        return 'OOP';
    }
    return phaseCorr.toFixed(2);
}

export type GlutenPanelDerived = {
    topologyMeta: (typeof TOPOLOGY_META)[GlutenTopology];
    accentColor: string;
    ratioRange: GlutenControlRange;
    attackRange: GlutenControlRange;
    effectiveRatio: number;
    effectiveAttack: number;
    characterStages: GlutenTopology[];
};

export function glutenPanelDerived(patch: GlutenPatch): GlutenPanelDerived {
    const topologyMeta = TOPOLOGY_META[patch.topology];
    const ratioRange = glutenRatioRange(patch.topology);
    const attackRange = glutenAttackRange(patch.topology);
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
    const characterStages: GlutenTopology[] = [patch.topology];
    if (patch.blendTopology !== patch.topology) {
        characterStages.push(patch.blendTopology);
    }
    return {
        topologyMeta,
        accentColor: topologyMeta.color,
        ratioRange,
        attackRange,
        effectiveRatio: clampToRange(patch.ratio, ratioRange),
        effectiveAttack: clampToRange(patch.attack, attackRange),
        characterStages,
    };
}
