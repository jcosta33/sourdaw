/**
 * Shared components and constants for EffectsTab.
 *
 * Extracted to keep EffectsTab focused on routing/view logic.
 */
import { type ReactElement, useId } from 'react';

import {
    Waves,
    Plus,
    Sliders,
    Music2,
    Activity,
    Zap,
    BarChart3,
    Settings2,
    Shuffle,
    TriangleRight,
    GitBranch,
    AlertCircle,
    type LucideIcon,
} from 'lucide-react';

import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Row, Stack } from '#/components/layout';
import { executeAddDeviceAction } from '#/modules/Arrangement/useCases';
import { PLUGIN_DRAG_MIME_TYPE } from '#/utils/dragMimeTypes';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type PluginDescriptorView as PluginDescriptor } from '../../../models/PluginDescriptorViewTypes';

import { type SidebarPanelActions } from './SidebarTypes';

// ── Types ───────────────────────────────────────────────────────────────────

export type EffectPlugin = PluginDescriptor;

/**
 * The one browser add path. A committed-degraded outcome still carries the
 * device id: the device is in project truth even when the runtime could not
 * realize it, so the follow-up reveal may open on it. A refused add carries
 * `null`, which callers must not reveal.
 */
export function addDeviceThroughAction(
    trackId: string | null,
    deviceType: string,
    afterApplied?: (deviceId: string | null) => void
): void {
    if (!trackId) {
        return;
    }
    void executeAddDeviceAction(trackId, deviceType).then((result) => afterApplied?.(result.deviceId));
}

export type EffectGroup = {
    id: string;
    label: string;
    description: string;
    icon: LucideIcon;
    categories: string[];
};

// ── Effect category groups ───────────────────────────────────────────────────

export const EFFECT_GROUPS: EffectGroup[] = [
    {
        id: 'eq-filter',
        label: 'EQ & Filter',
        description: 'Cuts, boosts & sweeps',
        icon: BarChart3,
        categories: ['eq', 'filter', 'proof'],
    },
    {
        id: 'dynamics',
        label: 'Dynamics',
        description: 'Compress, limit, gate',
        icon: Activity,
        categories: [
            'compressor',
            'sidechain-compressor',
            'limiter',
            'gate',
            'expander',
            'deesser',
            'de-esser',
            'gluten',
            'crust',
            'transient-shaper',
        ],
    },
    {
        id: 'time-space',
        label: 'Time & Space',
        description: 'Reverb, delay, chorus',
        icon: Waves,
        categories: ['reverb', 'delay', 'chorus', 'flanger', 'phaser', 'tremolo', 'echo', 'dutch-oven'],
    },
    {
        id: 'distortion',
        label: 'Saturation & Drive',
        description: 'Overdrive & bitcrush',
        icon: Zap,
        categories: ['distortion', 'bitcrusher', 'saturation', 'overdrive', 'grinder', 'bacteria'],
    },
    {
        id: 'utility',
        label: 'Utility',
        description: 'Gain, pan & width',
        icon: Settings2,
        categories: ['gain', 'autopan', 'auto-pan', 'meter', 'dc', 'widener', 'native-scoring', 'knead'],
    },
];

// ── Modulator source → icon/color ────────────────────────────────────────────

export const MODULATOR_SOURCE_META: Record<string, { icon: LucideIcon; color: string; label: string }> = {
    lfo: {
        icon: Waves,
        color: 'bg-[var(--color-accent-lavender)]/20 text-[var(--color-accent-lavender)]',
        label: 'LFO',
    },
    envelope: {
        icon: Activity,
        color: 'bg-[var(--color-accent-peach)]/20 text-[var(--color-accent-peach)]',
        label: 'Envelope',
    },
    random: {
        icon: Shuffle,
        color: 'bg-[var(--color-accent-lavender)]/20 text-[var(--color-accent-lavender)]',
        label: 'Random',
    },
    step: {
        icon: TriangleRight,
        color: 'bg-[var(--color-accent-mint)]/20 text-[var(--color-accent-mint)]',
        label: 'Step',
    },
    midi: {
        icon: GitBranch,
        color: 'bg-[var(--color-accent-cyan)]/20 text-[var(--color-accent-cyan)]',
        label: 'MIDI',
    },
};

// ── NavCard ──────────────────────────────────────────────────────────────────

/**
 * A category row: a recessed 42px button with the category glyph, its name and
 * count on the first line, and its description on the second. The full
 * description stays in the button's text; the line truncates only visually.
 */
export const NavCard = ({
    icon: Icon,
    label,
    description,
    count,
    routeId,
    onClick,
}: {
    icon: LucideIcon;
    label: string;
    description: string;
    count?: number;
    /** The route this row opens; focus returns here when Back pops to the list. */
    routeId?: string;
    onClick: () => void;
}): ReactElement => {
    const labelId = useId();
    const countId = useId();
    const descriptionId = useId();
    const labelledBy = count === undefined ? labelId : `${labelId} ${countId}`;

    return (
        <button
            type="button"
            title={description}
            data-route-id={routeId}
            aria-labelledby={labelledBy}
            aria-describedby={descriptionId}
            className={cn(
                'group flex h-[42px] w-full min-w-0 items-center gap-2.5 rounded-[4px] py-0 pr-2.5 pl-2 text-left daw-recess hover:bg-[var(--color-browser-row-hover)] transition-colors',
                FOCUS_ROW_CLASS_NAME,
                FORCED_EDGE_CLASS_NAME
            )}
            onClick={onClick}
        >
            <span className="flex size-7 shrink-0 items-center justify-center text-[var(--color-browser-row-glyph)] group-hover:text-[var(--color-browser-row-glyph-hover)]">
                <Icon className="size-4" strokeWidth={1.2} aria-hidden="true" />
            </span>
            <span className="grid min-w-0 flex-1 gap-0.5 leading-[1.3]">
                <span className="flex min-w-0 items-baseline justify-between gap-2">
                    <span id={labelId} className="truncate text-[13px] text-text-name group-hover:text-text-primary">
                        {label}
                    </span>
                    {count === undefined ? null : (
                        <span
                            id={countId}
                            className="shrink-0 text-[11px] text-[var(--color-browser-row-meta)] tabular-nums"
                        >
                            {count}
                        </span>
                    )}
                </span>
                <span id={descriptionId} className="truncate text-[11px] text-[var(--color-browser-row-meta)]">
                    {description}
                </span>
            </span>
        </button>
    );
};

// ── EffectItem ───────────────────────────────────────────────────────────────

/**
 * Adds by `plugin.id`: the id is the key a device is stored under. Catalog names
 * are unique for new adds, but a stored device may carry an older name (the Faust
 * De-esser, LUFS meter and widener once shared their builtins' names), so every
 * resolver matches a device's type before any name.
 */
export const EffectItem = ({
    plugin,
    selectedTrackId,
    panelActions,
}: {
    plugin: EffectPlugin;
    selectedTrackId: string | null;
    panelActions?: SidebarPanelActions;
}): ReactElement => {
    // A plain device owns no panel, so the inspector is where the add shows up;
    // without it a click looks inert and users click again, stacking duplicates.
    const addPlugin = (): void => {
        addDeviceThroughAction(selectedTrackId, plugin.id, (deviceId) => {
            if (deviceId !== null) {
                panelActions?.revealDevice(deviceId);
            }
        });
    };

    return (
        <Stack
            justify="center"
            className="group rounded-md px-3 py-2.5 bg-gradient-to-br from-surface-raised to-surface-base border border-border/20 hover:border-border/40 hover:from-surface-overlay transition-all cursor-grab active:cursor-grabbing relative overflow-hidden shadow-sm"
            draggable
            onDragStart={(event) => {
                event.dataTransfer.setData(PLUGIN_DRAG_MIME_TYPE, JSON.stringify({ name: plugin.name, id: plugin.id }));
                event.dataTransfer.effectAllowed = 'copy';
            }}
            onClick={addPlugin}
            title={
                selectedTrackId ? `Add "${plugin.name}" to selected track` : 'Drag to a track or select a track first'
            }
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    addPlugin();
                }
            }}
        >
            <Row justify="between">
                <Stack className="min-w-0">
                    <span className="text-[12px] font-semibold text-text-name group-hover:text-text-primary leading-tight block truncate drop-shadow-sm">
                        {plugin.name}
                    </span>
                    <span className="text-[10px] text-muted-foreground/70 mt-0.5 capitalize">
                        {plugin.category || 'Effect'}
                    </span>
                </Stack>
                <Stack align="end" gap={1} shrink={false} className="ml-2">
                    {selectedTrackId ? (
                        <Plus
                            className="size-3.5 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity"
                            aria-hidden="true"
                        />
                    ) : null}
                    <span className="text-[9px] font-medium text-muted-foreground/60 tabular-nums bg-surface-base/50 px-1 rounded">
                        {plugin.parameters.length} params
                    </span>
                </Stack>
            </Row>
        </Stack>
    );
};

// ── UnimplementedBadge ───────────────────────────────────────────────────────

export const UnimplementedBadge = (): ReactElement => (
    <DawMicroBadge
        tone="peach"
        className="ml-1 text-[var(--color-accent-peach)]/70"
        title="Not yet implemented — no audio effect"
    >
        <AlertCircle className="size-2.5" aria-hidden="true" />
        Soon
    </DawMicroBadge>
);

// ── SoonBadge ────────────────────────────────────────────────────────────────

export const SoonBadge = (): ReactElement => (
    <DawMicroBadge
        tone="peach"
        className="border-transparent bg-transparent px-0 text-[var(--color-accent-peach)]/60 shadow-none"
    >
        soon
    </DawMicroBadge>
);

// ── Music2 re-export for EffectsTab convenience ──────────────────────────────
export { Music2, Waves, Sliders };
