import { Music2, Sparkles, type LucideIcon } from 'lucide-react';

import { type PluginScanState } from '#/modules/PluginHost/stores';
import { isSupportedPluginFormat } from '#/modules/PluginHost/useCases';
import { type LibraryState } from '#/modules/SampleLibrary/stores';
import { NOTE_NAMES } from '#/utils/noteNames';

import { type PluginDescriptorView as PluginDescriptor } from '../../../../models/PluginDescriptorViewTypes';
import { type SoundPresetView as SoundPreset } from '../../../../models/SoundPresetViewTypes';
import { CATEGORY_ICONS, formatCategoryLabel, type SampleItem } from '../../../components/Sidebar/sidebarConstants';
import { OTHER_EFFECTS_ICON, findEffectGroup } from '../effectsTabHelpers';
import { getPremiumMatches, isSoundPreset, type PremiumInstrumentId } from '../instrumentsTab/catalog';

export const DEFAULT_VISIBLE_PER_KIND = 6;

export type SearchKind = 'instruments' | 'effects' | 'plugins' | 'samples';
export type BrowserSearchTab = 'instruments' | 'effects' | 'library';
export type SongFitInfo = { tempoFits: boolean; keyFits: boolean };

type LibrarySample = LibraryState['samples'][number];
type ScannedPlugin = PluginScanState['scannedPlugins'][number];

export type CrossKindSearchItem =
    | {
          kind: 'premium-instrument';
          id: string;
          instrumentId: PremiumInstrumentId;
          label: string;
          subtitle: string;
          icon: LucideIcon;
      }
    | {
          kind: 'instrument-preset';
          id: string;
          preset: SoundPreset;
          label: string;
          subtitle: string;
          icon: LucideIcon;
      }
    | {
          kind: 'effect-device';
          id: string;
          deviceId: string;
          label: string;
          subtitle: string;
          icon: LucideIcon;
          isPremium: boolean;
      }
    | {
          kind: 'midi-effect';
          id: string;
          deviceId: string;
          label: string;
          subtitle: string;
          icon: LucideIcon;
      }
    | {
          kind: 'fx-preset';
          id: string;
          preset: SoundPreset;
          label: string;
          subtitle: string;
          icon: LucideIcon;
      }
    | {
          kind: 'external-plugin';
          id: string;
          pluginId: string;
          label: string;
          subtitle: string;
      }
    | {
          kind: 'library-sample';
          id: string;
          sample: LibrarySample;
          label: string;
          bpm?: number;
          musicalKey?: string;
          durationText?: string;
          favorite: boolean;
          songFit: SongFitInfo;
      }
    | {
          kind: 'user-sample';
          id: string;
          sample: SampleItem;
          label: string;
          durationText: string;
          favorite: boolean;
      };

export type CrossKindSearchSection = {
    kind: SearchKind;
    heading: string;
    totalCount: number;
    items: CrossKindSearchItem[];
};

export type BuildSearchSectionsInput = {
    query: string;
    activeTab: BrowserSearchTab;
    factoryPresets: readonly SoundPreset[];
    userPresets: readonly SoundPreset[];
    platformPlugins: readonly PluginDescriptor[];
    scannedPlugins: readonly ScannedPlugin[];
    hasNativePlugins: boolean;
    librarySamples: readonly LibrarySample[];
    userSamples: readonly SampleItem[];
    favorites: ReadonlySet<string>;
    songTempo: number;
    songKey?: { keyRoot: number; scaleName: string };
};

const FX_PRESET_CATEGORIES = new Set(['fx', 'vocal']);
const YEAST_SEARCH_TEXT = 'yeast midi fx arpeggiator chord generator scale quantizer';

const PREMIUM_EFFECT_SUBTITLES: Record<string, string> = {
    'dutch-oven': 'Reverb',
    gluten: 'Compressor',
    grinder: 'Guitar amp',
    bacteria: 'Multi-effect',
    crust: 'Limiter',
    proof: 'Mastering',
    'native-scoring': 'Tuner',
};

const PREMIUM_INSTRUMENT_META: Record<PremiumInstrumentId, { label: string; subtitle: string; icon: LucideIcon }> = {
    fermenter: { label: 'Fermenter', subtitle: 'Synth', icon: CATEGORY_ICONS.synth },
    toaster: { label: 'Toaster', subtitle: 'Drum machine', icon: CATEGORY_ICONS.drums },
    levain: { label: 'Levain', subtitle: 'Orchestra', icon: CATEGORY_ICONS.strings },
    crumbs: { label: 'Crumbs', subtitle: 'Sampler', icon: CATEGORY_ICONS.synth },
    'grand-boule': { label: 'Grand Boule', subtitle: 'Piano', icon: CATEGORY_ICONS.keys },
};

const SECTION_ORDER_BY_TAB: Record<BrowserSearchTab, readonly SearchKind[]> = {
    instruments: ['instruments', 'effects', 'plugins', 'samples'],
    effects: ['effects', 'plugins', 'instruments', 'samples'],
    library: ['samples', 'instruments', 'effects', 'plugins'],
};

const SECTION_HEADINGS: Record<SearchKind, string> = {
    instruments: 'Instruments',
    effects: 'Effects',
    plugins: 'Plugins',
    samples: 'Samples',
};

const FLAT_EQUIVALENTS: Record<string, string> = {
    Db: 'C#',
    Eb: 'D#',
    Gb: 'F#',
    Ab: 'G#',
    Bb: 'A#',
};

const MAJOR_KEY_DISPLAY = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'] as const;
const MINOR_KEY_DISPLAY = ['Cm', 'C♯m', 'Dm', 'E♭m', 'Em', 'Fm', 'F♯m', 'Gm', 'G♯m', 'Am', 'B♭m', 'Bm'] as const;

type KeyParts = { pitchClass: number; mode: 'major' | 'minor' };

function findPitchClass(pitch: string): number {
    for (const [index, noteName] of NOTE_NAMES.entries()) {
        if (noteName === pitch) {
            return index;
        }
    }
    return -1;
}

function parseKeyParts(raw: string): KeyParts | undefined {
    const normalized = raw.trim().replaceAll('♭', 'b').replaceAll('♯', '#');
    const isMinor = normalized.endsWith('m') || normalized.endsWith('M');
    const pitchPart = isMinor ? normalized.slice(0, -1) : normalized;
    if (pitchPart.length === 0) {
        return undefined;
    }
    const canonical = pitchPart.charAt(0).toUpperCase() + pitchPart.slice(1);
    const sharpPitch = FLAT_EQUIVALENTS[canonical] ?? canonical;
    const pitchClass = findPitchClass(sharpPitch);
    if (pitchClass < 0) {
        return undefined;
    }
    return { pitchClass, mode: isMinor ? 'minor' : 'major' };
}

function formatDisplayKey(raw: string): string {
    const parts = parseKeyParts(raw);
    if (!parts) {
        return raw;
    }
    const table = parts.mode === 'minor' ? MINOR_KEY_DISPLAY : MAJOR_KEY_DISPLAY;
    return table[parts.pitchClass] ?? raw;
}

function readSongKeyParts(songKey?: { keyRoot: number; scaleName: string }): KeyParts | undefined {
    if (!songKey) {
        return undefined;
    }
    if (songKey.scaleName !== 'major' && songKey.scaleName !== 'minor') {
        return undefined;
    }
    if (!Number.isInteger(songKey.keyRoot) || songKey.keyRoot < 0 || songKey.keyRoot >= 12) {
        return undefined;
    }
    return { pitchClass: songKey.keyRoot, mode: songKey.scaleName };
}

function doesKeyFitSong(sampleKey: string | undefined, songKeyParts: KeyParts | undefined): boolean {
    if (!sampleKey || !songKeyParts) {
        return false;
    }
    const parsed = parseKeyParts(sampleKey);
    if (!parsed) {
        return false;
    }
    if (parsed.pitchClass === songKeyParts.pitchClass && parsed.mode === songKeyParts.mode) {
        return true;
    }
    const relativePitch =
        songKeyParts.mode === 'major' ? (songKeyParts.pitchClass + 9) % 12 : (songKeyParts.pitchClass + 3) % 12;
    const relativeMode = songKeyParts.mode === 'major' ? 'minor' : 'major';
    return parsed.pitchClass === relativePitch && parsed.mode === relativeMode;
}

function computeSongFit(
    sampleBpm: number | undefined,
    sampleKey: string | undefined,
    songTempo: number,
    songKeyParts: KeyParts | undefined
): SongFitInfo {
    return {
        tempoFits: sampleBpm !== undefined && Math.round(sampleBpm) === Math.round(songTempo),
        keyFits: doesKeyFitSong(sampleKey, songKeyParts),
    };
}

function formatDurationClock(seconds: number): string {
    const totalSeconds = Math.max(0, Math.round(seconds));
    const minutes = Math.floor(totalSeconds / 60);
    const remainder = totalSeconds % 60;
    return `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function matchesPreset(preset: SoundPreset, query: string): boolean {
    return (
        preset.name.toLowerCase().includes(query) ||
        preset.category.toLowerCase().includes(query) ||
        preset.tags.some((tag) => tag.toLowerCase().includes(query))
    );
}

function buildInstrumentItems(
    query: string,
    factoryPresets: readonly SoundPreset[],
    userPresets: readonly SoundPreset[]
): CrossKindSearchItem[] {
    const items: CrossKindSearchItem[] = [];
    const crumbsSupported = factoryPresets.some((preset) => preset.id === 'sampler-default');
    for (const id of getPremiumMatches(query, crumbsSupported)) {
        const meta = PREMIUM_INSTRUMENT_META[id];
        items.push({
            kind: 'premium-instrument',
            id: `premium-instrument:${id}`,
            instrumentId: id,
            label: meta.label,
            subtitle: meta.subtitle,
            icon: meta.icon,
        });
    }
    for (const preset of factoryPresets) {
        if (isSoundPreset(preset) && matchesPreset(preset, query)) {
            items.push({
                kind: 'instrument-preset',
                id: `instrument-preset:${preset.id}`,
                preset,
                label: preset.name,
                subtitle: formatCategoryLabel(preset.category),
                icon: CATEGORY_ICONS[preset.category],
            });
        }
    }
    for (const preset of userPresets) {
        if (matchesPreset(preset, query)) {
            items.push({
                kind: 'instrument-preset',
                id: `instrument-preset:${preset.id}`,
                preset,
                label: preset.name,
                subtitle: formatCategoryLabel(preset.category),
                icon: CATEGORY_ICONS[preset.category],
            });
        }
    }
    return items;
}

function matchesFxPreset(preset: SoundPreset, query: string): boolean {
    return (
        FX_PRESET_CATEGORIES.has(preset.category) &&
        (preset.name.toLowerCase().includes(query) || preset.tags.some((tag) => tag.toLowerCase().includes(query)))
    );
}

function buildEffectItems(
    query: string,
    platformPlugins: readonly PluginDescriptor[],
    factoryPresets: readonly SoundPreset[]
): CrossKindSearchItem[] {
    const effectItems: Extract<CrossKindSearchItem, { kind: 'effect-device' }>[] = [];
    for (const plugin of platformPlugins) {
        if (plugin.category === 'instrument' || plugin.id === 'yeast') {
            continue;
        }
        const matches = plugin.name.toLowerCase().includes(query) || plugin.category.toLowerCase().includes(query);
        if (!matches) {
            continue;
        }
        const premiumSubtitle = PREMIUM_EFFECT_SUBTITLES[plugin.id];
        const fallbackSubtitle = plugin.category.charAt(0).toUpperCase() + plugin.category.slice(1);
        effectItems.push({
            kind: 'effect-device',
            id: `effect-device:${plugin.id}`,
            deviceId: plugin.id,
            label: plugin.name,
            subtitle: premiumSubtitle ?? fallbackSubtitle,
            icon: findEffectGroup(plugin.id)?.icon ?? OTHER_EFFECTS_ICON,
            isPremium: premiumSubtitle !== undefined,
        });
    }
    effectItems.sort((alpha, beta) => {
        if (alpha.isPremium && !beta.isPremium) {
            return -1;
        }
        if (!alpha.isPremium && beta.isPremium) {
            return 1;
        }
        return 0;
    });
    const items: CrossKindSearchItem[] = [...effectItems];
    if (YEAST_SEARCH_TEXT.includes(query)) {
        items.push({
            kind: 'midi-effect',
            id: 'midi-effect:yeast',
            deviceId: 'yeast',
            label: 'Yeast',
            subtitle: 'MIDI FX',
            icon: Music2,
        });
    }
    for (const preset of factoryPresets) {
        if (matchesFxPreset(preset, query)) {
            items.push({
                kind: 'fx-preset',
                id: `fx-preset:${preset.id}`,
                preset,
                label: preset.name,
                subtitle: 'Effect chain',
                icon: Sparkles,
            });
        }
    }
    return items;
}

function buildPluginItems(
    query: string,
    scannedPlugins: readonly ScannedPlugin[],
    hasNativePlugins: boolean
): CrossKindSearchItem[] {
    if (!hasNativePlugins) {
        return [];
    }
    const items: CrossKindSearchItem[] = [];
    for (const plugin of scannedPlugins) {
        if (!isSupportedPluginFormat(plugin.format)) {
            continue;
        }
        const matches =
            plugin.name.toLowerCase().includes(query) ||
            plugin.vendor.toLowerCase().includes(query) ||
            plugin.category.toLowerCase().includes(query);
        if (!matches) {
            continue;
        }
        items.push({
            kind: 'external-plugin',
            id: `external-plugin:${plugin.id}`,
            pluginId: plugin.id,
            label: plugin.name,
            subtitle: [plugin.format.toUpperCase(), plugin.vendor].filter(Boolean).join(', '),
        });
    }
    return items;
}

function matchesLibrarySample(sample: LibrarySample, query: string): boolean {
    return (
        sample.displayName.toLowerCase().includes(query) ||
        sample.folder.toLowerCase().includes(query) ||
        sample.relativePath.toLowerCase().includes(query) ||
        sample.tags.some((tag) => tag.toLowerCase().includes(query))
    );
}

function buildLibrarySampleItem(
    sample: LibrarySample,
    songTempo: number,
    songKeyParts: KeyParts | undefined
): Extract<CrossKindSearchItem, { kind: 'library-sample' }> {
    const item: Extract<CrossKindSearchItem, { kind: 'library-sample' }> = {
        kind: 'library-sample',
        id: `library-sample:${sample.id}`,
        sample,
        label: sample.displayName,
        favorite: sample.favorite,
        songFit: computeSongFit(sample.analysis?.bpm, sample.analysis?.key, songTempo, songKeyParts),
    };
    if (sample.analysis?.bpm !== undefined) {
        item.bpm = sample.analysis.bpm;
    }
    if (sample.analysis?.key !== undefined) {
        item.musicalKey = formatDisplayKey(sample.analysis.key);
    }
    if (sample.format.durationSec !== undefined && sample.format.durationSec > 0) {
        item.durationText = formatDurationClock(sample.format.durationSec);
    }
    return item;
}

function buildSampleItems({
    query,
    librarySamples,
    userSamples,
    favorites,
    songTempo,
    songKey,
}: Pick<
    BuildSearchSectionsInput,
    'query' | 'librarySamples' | 'userSamples' | 'favorites' | 'songTempo' | 'songKey'
>): CrossKindSearchItem[] {
    const songKeyParts = readSongKeyParts(songKey);
    const items: CrossKindSearchItem[] = [];
    for (const sample of librarySamples) {
        if (matchesLibrarySample(sample, query)) {
            items.push(buildLibrarySampleItem(sample, songTempo, songKeyParts));
        }
    }
    for (const sample of userSamples) {
        const matches = sample.name.toLowerCase().includes(query) || sample.category.toLowerCase().includes(query);
        if (matches) {
            items.push({
                kind: 'user-sample',
                id: `user-sample:${sample.id}`,
                sample,
                label: sample.name,
                durationText: sample.duration,
                favorite: favorites.has(sample.id),
            });
        }
    }
    return items;
}

export function buildSearchSections(input: BuildSearchSectionsInput): CrossKindSearchSection[] {
    const query = input.query.toLowerCase().trim();
    if (query.length === 0) {
        return [];
    }
    const itemsByKind: Record<SearchKind, CrossKindSearchItem[]> = {
        instruments: buildInstrumentItems(query, input.factoryPresets, input.userPresets),
        effects: buildEffectItems(query, input.platformPlugins, input.factoryPresets),
        plugins: buildPluginItems(query, input.scannedPlugins, input.hasNativePlugins),
        samples: buildSampleItems({
            query,
            librarySamples: input.librarySamples,
            userSamples: input.userSamples,
            favorites: input.favorites,
            songTempo: input.songTempo,
            songKey: input.songKey,
        }),
    };
    const sections: CrossKindSearchSection[] = [];
    for (const kind of SECTION_ORDER_BY_TAB[input.activeTab]) {
        const items = itemsByKind[kind];
        if (items.length > 0) {
            sections.push({
                kind,
                heading: SECTION_HEADINGS[kind],
                totalCount: items.length,
                items,
            });
        }
    }
    return sections;
}

export function getVisibleSearchItems(
    sections: readonly CrossKindSearchSection[],
    expandedKinds: ReadonlySet<SearchKind>
): CrossKindSearchItem[] {
    const visible: CrossKindSearchItem[] = [];
    for (const section of sections) {
        let slice = section.items;
        if (!expandedKinds.has(section.kind)) {
            slice = section.items.slice(0, DEFAULT_VISIBLE_PER_KIND);
        }
        for (const item of slice) {
            visible.push(item);
        }
    }
    return visible;
}
