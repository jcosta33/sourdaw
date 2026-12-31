/**
 * Shared components and constants for EffectsTab.
 *
 * Extracted to keep EffectsTab focused on routing/view logic.
 */
import { type DragEvent, Fragment, type ReactElement } from 'react';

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

import { DawBrowserRow } from '#/components/daw/DawBrowserRow';
import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { executeAddDeviceAction } from '#/modules/Arrangement/useCases';
import { PLUGIN_DRAG_MIME_TYPE } from '#/utils/dragMimeTypes';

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

export const OTHER_EFFECTS_ICON: LucideIcon = Settings2;

export function findEffectGroup(pluginId: string): EffectGroup | undefined {
    const fullId = pluginId.toLowerCase();
    const idKey = fullId.replace(/^builtin-/, '').replace(/^native-/, '');

    // A category key may name the full catalog id (`native-scoring`), so
    // the unstripped id joins the comparison; `builtin-` ids keep
    // classifying by their stripped key.
    return EFFECT_GROUPS.find((group) =>
        group.categories.some((key) => fullId === key || fullId.includes(key) || idKey === key || idKey.includes(key))
    );
}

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

// ── EffectItem ───────────────────────────────────────────────────────────────

function describeDevice(plugin: EffectPlugin, selectedTrackId: string | null): string {
    const category = plugin.category || 'Effect';
    const categoryName = `${category.charAt(0).toUpperCase()}${category.slice(1)}`;
    const facts = `${categoryName} · ${plugin.parameters.length} params`;
    if (selectedTrackId) {
        return `${facts}. Add "${plugin.name}" to selected track`;
    }
    return `${facts}. Drag to a track or select a track first`;
}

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

    const startDrag = (event: DragEvent<HTMLButtonElement>): void => {
        event.dataTransfer.setData(PLUGIN_DRAG_MIME_TYPE, JSON.stringify({ name: plugin.name, id: plugin.id }));
        event.dataTransfer.effectAllowed = 'copy';
    };

    return (
        <DawBrowserRow
            icon={findEffectGroup(plugin.id)?.icon ?? OTHER_EFFECTS_ICON}
            label={plugin.name}
            description={describeDevice(plugin, selectedTrackId)}
            hoverMark={selectedTrackId ? Plus : undefined}
            onDragStart={startDrag}
            isSinglePress
            onClick={addPlugin}
        />
    );
};

// ── EffectDeviceList ─────────────────────────────────────────────────────────

type EffectBlock =
    { kind: 'card'; id: string; card: ReactElement } | { kind: 'rows'; id: string; plugins: EffectPlugin[] };

/** The premium cards and the unbroken runs of plain devices between them, in the order the devices came. */
function splitIntoBlocks(
    plugins: readonly EffectPlugin[],
    renderCard: (id: string) => ReactElement | null
): EffectBlock[] {
    const blocks: EffectBlock[] = [];
    for (const plugin of plugins) {
        const card = renderCard(plugin.id);
        const previous = blocks.at(-1);
        if (card) {
            blocks.push({ kind: 'card', id: plugin.id, card });
        } else if (previous?.kind === 'rows') {
            previous.plugins.push(plugin);
        } else {
            blocks.push({ kind: 'rows', id: plugin.id, plugins: [plugin] });
        }
    }
    return blocks;
}

/** A category's or a search's devices. Cards keep the route's card gap; plain rows lie against each other. */
export const EffectDeviceList = ({
    plugins,
    renderCard,
    selectedTrackId,
    panelActions,
}: {
    plugins: readonly EffectPlugin[];
    renderCard: (id: string) => ReactElement | null;
    selectedTrackId: string | null;
    panelActions?: SidebarPanelActions;
}): ReactElement => (
    <>
        {splitIntoBlocks(plugins, renderCard).map((block) => {
            if (block.kind === 'card') {
                return <Fragment key={block.id}>{block.card}</Fragment>;
            }
            return (
                <div key={block.id} className="flex flex-col">
                    {block.plugins.map((plugin) => (
                        <EffectItem
                            key={plugin.id}
                            plugin={plugin}
                            selectedTrackId={selectedTrackId}
                            panelActions={panelActions}
                        />
                    ))}
                </div>
            );
        })}
    </>
);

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
