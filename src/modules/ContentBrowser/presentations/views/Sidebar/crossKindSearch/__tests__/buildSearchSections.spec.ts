import { describe, expect, it } from 'vitest';

import { type PluginScanState } from '#/modules/PluginHost/stores';
import { type LibraryState } from '#/modules/SampleLibrary/stores';
import { toBpm } from '#/utils/sampleBpm';

import { type PluginDescriptorView as PluginDescriptor } from '../../../../../models/PluginDescriptorViewTypes';
import { type SoundPresetView as SoundPreset } from '../../../../../models/SoundPresetViewTypes';
import {
    DEFAULT_VISIBLE_PER_KIND,
    buildSearchSections,
    getVisibleSearchItems,
    type BuildSearchSectionsInput,
    type SearchKind,
} from '../buildSearchSections';

type LibrarySample = LibraryState['samples'][number];
type ScannedPlugin = PluginScanState['scannedPlugins'][number];
type SampleKey = NonNullable<NonNullable<LibrarySample['analysis']>['key']>;

function makePreset(overrides: Partial<SoundPreset> = {}): SoundPreset {
    return {
        id: 'preset-1',
        name: 'Warm Pad',
        category: 'pad',
        description: '',
        trackKind: 'midi',
        devices: [],
        tags: [],
        author: 'Sourdaw',
        isFactory: true,
        ...overrides,
    };
}

function makePlugin(overrides: Partial<PluginDescriptor> = {}): PluginDescriptor {
    return {
        id: 'builtin-reverb',
        name: 'Reverb',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        parameters: [],
        hasCustomUI: false,
        ...overrides,
    };
}

function makeScannedPlugin(overrides: Partial<ScannedPlugin> = {}): ScannedPlugin {
    return {
        id: 'ext-1',
        name: 'Warmline Tape',
        vendor: 'Ashmoor Audio',
        format: 'clap',
        category: 'effect',
        path: '/plugins/warmline.clap',
        version: '1.0.0',
        descriptor_id: 'com.ashmoor.warmline',
        num_inputs: 2,
        num_outputs: 2,
        num_parameters: 4,
        has_custom_ui: true,
        ...overrides,
    };
}

function makeSample(overrides: Partial<LibrarySample> = {}): LibrarySample {
    return {
        id: 'sample-1',
        libraryRootId: 'root-1',
        relativePath: 'Loops/Warm Sub Loop.wav',
        displayName: 'Warm Sub Loop',
        ext: 'wav',
        folder: 'Loops',
        sync: { exists: true, status: 'analyzed' },
        format: { durationSec: 7 },
        tags: [],
        favorite: false,
        ...overrides,
    };
}

function baseInput(overrides: Partial<BuildSearchSectionsInput> = {}): BuildSearchSectionsInput {
    return {
        query: 'warm',
        activeTab: 'instruments',
        factoryPresets: [],
        userPresets: [],
        platformPlugins: [],
        scannedPlugins: [],
        hasNativePlugins: true,
        librarySamples: [],
        userSamples: [],
        favorites: new Set<string>(),
        songTempo: 132,
        songKey: { keyRoot: 5, scaleName: 'minor' },
        ...overrides,
    };
}

describe('buildSearchSections', () => {
    it('matches across Instruments, Effects, Plugins, and Samples with per-kind counts', () => {
        const sections = buildSearchSections(
            baseInput({
                factoryPresets: [
                    makePreset({ id: 'p-pad', name: 'Warm Pad', category: 'pad' }),
                    makePreset({ id: 'p-keys', name: 'Warm Rhodes', category: 'keys' }),
                    makePreset({ id: 'p-fx', name: 'Warm Overdrive', category: 'fx', trackKind: 'audio' }),
                ],
                platformPlugins: [makePlugin({ id: 'builtin-warmth', name: 'Warmth Drive' })],
                scannedPlugins: [makeScannedPlugin()],
                librarySamples: [makeSample()],
            })
        );

        expect(sections.map((section) => [section.kind, section.totalCount])).toEqual([
            ['instruments', 2],
            ['effects', 2],
            ['plugins', 1],
            ['samples', 1],
        ]);
        expect(sections[2]?.items[0]).toMatchObject({ subtitle: 'CLAP, Ashmoor Audio' });
    });

    it.each([
        { activeTab: 'instruments' as const, expected: ['instruments', 'effects', 'plugins', 'samples'] },
        { activeTab: 'effects' as const, expected: ['effects', 'plugins', 'instruments', 'samples'] },
        { activeTab: 'library' as const, expected: ['samples', 'instruments', 'effects', 'plugins'] },
    ])('orders sections with $activeTab tab first', ({ activeTab, expected }) => {
        const sections = buildSearchSections(
            baseInput({
                activeTab,
                factoryPresets: [
                    makePreset({ id: 'p-pad', name: 'Warm Pad', category: 'pad' }),
                    makePreset({ id: 'p-fx', name: 'Warm Overdrive', category: 'fx', trackKind: 'audio' }),
                ],
                scannedPlugins: [makeScannedPlugin()],
                librarySamples: [makeSample()],
            })
        );

        expect(sections.map((section) => section.kind)).toEqual(expected);
    });

    it('sorts premium effects above plain effects inside the Effects section', () => {
        const sections = buildSearchSections(
            baseInput({
                query: 'u',
                platformPlugins: [
                    makePlugin({ id: 'builtin-eq', name: 'Utility EQ' }),
                    makePlugin({ id: 'crust', name: 'Crust' }),
                    makePlugin({ id: 'builtin-gain', name: 'Utility Gain' }),
                    makePlugin({ id: 'gluten', name: 'Gluten' }),
                ],
            })
        );

        const effectsSection = sections.find((section) => section.kind === 'effects');
        expect(effectsSection?.items.map((item) => item.label)).toEqual([
            'Crust',
            'Gluten',
            'Utility EQ',
            'Utility Gain',
            'Yeast',
        ]);
    });

    it('computes BPM and key song fit for exact tempo, same key, and relative major/minor', () => {
        const sections = buildSearchSections(
            baseInput({
                songTempo: 132,
                songKey: { keyRoot: 5, scaleName: 'minor' },
                librarySamples: [
                    makeSample({
                        id: 's-same',
                        displayName: 'Warm Sub Loop',
                        analysis: { bpm: toBpm(132), key: 'Fm' as SampleKey },
                    }),
                    makeSample({
                        id: 's-relative',
                        displayName: 'Warm Chord Bed',
                        analysis: { bpm: toBpm(132.4), key: 'G#' as SampleKey },
                    }),
                    makeSample({
                        id: 's-miss',
                        displayName: 'Warm Reese',
                        analysis: { bpm: toBpm(140), key: 'Gm' as SampleKey },
                    }),
                ],
            })
        );

        const sampleSection = sections.find((section) => section.kind === 'samples');
        const items = sampleSection?.items ?? [];
        expect(items[0]).toMatchObject({
            musicalKey: 'Fm',
            songFit: { tempoFits: true, keyFits: true },
        });
        expect(items[1]).toMatchObject({
            musicalKey: 'A♭',
            songFit: { tempoFits: true, keyFits: true },
        });
        expect(items[2]).toMatchObject({
            musicalKey: 'Gm',
            songFit: { tempoFits: false, keyFits: false },
        });
    });

    it('caps visible items at 6 per kind unless that kind is expanded', () => {
        const samples = Array.from({ length: 9 }, (_, index) =>
            makeSample({ id: `s-${index}`, displayName: `Warm Sample ${index + 1}` })
        );
        const sections = buildSearchSections(baseInput({ librarySamples: samples }));

        const collapsed = getVisibleSearchItems(sections, new Set<SearchKind>());
        expect(collapsed).toHaveLength(DEFAULT_VISIBLE_PER_KIND);

        const expanded = getVisibleSearchItems(sections, new Set<SearchKind>(['samples']));
        expect(expanded).toHaveLength(9);
    });
});
