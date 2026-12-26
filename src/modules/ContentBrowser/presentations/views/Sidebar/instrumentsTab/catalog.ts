import { type LucideIcon } from 'lucide-react';

import { isDeviceReleaseAdmitted } from '#/infra/release/deviceReleaseAdmission';

import { hasOwnPresetExplorer } from '../../../../models/DevicePresetExplorerByDeviceType';
import { type SoundPresetView as SoundPreset, type SoundPresetCategory } from '../../../../models/SoundPresetViewTypes';
import { CATEGORY_COLORS, CATEGORY_ICONS, PRESET_CATEGORIES } from '../../../components/Sidebar/sidebarConstants';
import { type SidebarRoute } from '../SidebarTypes';

export type InstrumentGroup = {
    label: string;
    description: string;
    categories: SoundPresetCategory[];
};

export const INSTRUMENT_GROUPS: InstrumentGroup[] = [
    {
        label: 'Synth Instruments',
        description: 'Subtractive, FM & morphing synthesis',
        categories: ['synth', 'bass', 'lead', 'pad', 'keys'],
    },
    {
        label: 'Acoustic & Percussion',
        description: 'Strings, guitar & drums — plays on MIDI or audio tracks',
        categories: ['strings', 'drums', 'guitar'],
    },
];

export const GRAND_BOULE_RELEASED = isDeviceReleaseAdmitted('grand-boule');

// Categories that belong in the Effects tab, not here
export const EFFECTS_CATEGORIES = new Set<SoundPresetCategory>(['fx', 'vocal']);

// Per-category descriptions for richer context in the browser
export const CATEGORY_SUBTITLES: Partial<Record<SoundPresetCategory, string>> = {
    synth: 'Subtractive — osc + filter',
    bass: 'Sub, acid & analog bass',
    lead: 'Mono leads & arpeggios',
    pad: 'Evolving ambient pads',
    keys: 'Rhodes, organ & FM piano',
    drums: '808 kits & acoustic drums',
    guitar: 'Guitar FX chains',
    strings: 'String ensemble patches',
};

export type PremiumInstrumentId = 'fermenter' | 'toaster' | 'levain' | 'crumbs' | 'grand-boule';

export const PREMIUM_INSTRUMENT_IDS: readonly PremiumInstrumentId[] = [
    'fermenter',
    'toaster',
    'levain',
    'crumbs',
    'grand-boule',
];

export type InstrumentCatalog = {
    query: string;
    soundPresets: SoundPreset[];
    filteredUser: SoundPreset[];
    crumbsSupported: boolean;
    userPresetsVersion: number;
};

export type InstrumentCategoryMeta = {
    icon: LucideIcon;
    color: string;
    label: string;
    subtitle: string;
};

export function isSoundPreset(preset: SoundPreset): boolean {
    const hasCustomUi = preset.devices.some((device) => hasOwnPresetExplorer(device.type));
    return !hasCustomUi && !EFFECTS_CATEGORIES.has(preset.category);
}

function matchesInstrumentSearch(preset: SoundPreset, query: string): boolean {
    if (!query) {
        return true;
    }
    return (
        preset.name.toLowerCase().includes(query) ||
        preset.category.toLowerCase().includes(query) ||
        preset.tags.some((tag) => tag.toLowerCase().includes(query))
    );
}

export function deriveInstrumentCatalog(
    factoryPresets: SoundPreset[],
    userPresets: SoundPreset[],
    searchQuery: string,
    userPresetsVersion: number
): InstrumentCatalog {
    const query = searchQuery.toLowerCase().trim();
    const crumbsSupported = factoryPresets.some((preset) => preset.id === 'sampler-default');
    const soundPresets = factoryPresets.filter(
        (preset) => isSoundPreset(preset) && matchesInstrumentSearch(preset, query)
    );
    const filteredUser = userPresets.filter((preset) => matchesInstrumentSearch(preset, query));
    return { query, soundPresets, filteredUser, crumbsSupported, userPresetsVersion };
}

export function getPremiumMatches(query: string, crumbsSupported: boolean): PremiumInstrumentId[] {
    return PREMIUM_INSTRUMENT_IDS.filter((id) => {
        if (id === 'crumbs' && !crumbsSupported) {
            return false;
        }
        if (id === 'grand-boule' && !GRAND_BOULE_RELEASED) {
            return false;
        }
        const name = id.replace('-', ' ');
        return name.toLowerCase().includes(query) || (id === 'crumbs' && 'crumbs'.includes(query));
    });
}

export function isInstrumentsRootRoute(routeId: string): boolean {
    return routeId === 'instruments';
}

export function getInstrumentCategorySlug(routeId: string): string | null {
    if (!routeId.startsWith('instruments-')) {
        return null;
    }
    return routeId.split('-').slice(1).join('-');
}

export function getInstrumentCategoryMeta(category: SoundPresetCategory): InstrumentCategoryMeta {
    return {
        icon: CATEGORY_ICONS[category],
        color: CATEGORY_COLORS[category],
        label: category.charAt(0).toUpperCase() + category.slice(1),
        subtitle: CATEGORY_SUBTITLES[category] ?? '',
    };
}

export function buildInstrumentCategoryRoute(category: SoundPresetCategory): SidebarRoute {
    const meta = getInstrumentCategoryMeta(category);
    return {
        id: `instruments-${category}`,
        title: meta.label,
        icon: meta.icon,
        iconColor: meta.color.split(' ').find((token) => token.startsWith('text-')),
    };
}

export function getCategoriesWithPresets(soundPresets: readonly SoundPreset[]): SoundPresetCategory[] {
    return PRESET_CATEGORIES.filter(
        (category) => !EFFECTS_CATEGORIES.has(category) && soundPresets.some((preset) => preset.category === category)
    );
}

export function countCategoryPresets(soundPresets: readonly SoundPreset[], category: SoundPresetCategory): number {
    return soundPresets.filter((preset) => preset.category === category).length;
}

export function selectCategoryPresets(
    soundPresets: readonly SoundPreset[],
    filteredUser: readonly SoundPreset[],
    slug: string
): SoundPreset[] {
    if (slug === 'user') {
        return filteredUser.slice();
    }
    return soundPresets.filter((preset) => preset.category === slug);
}
