import { fireEvent, render, screen, within } from '@testing-library/react';
import { Cloud, Sparkles } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

import { type LibraryState } from '#/modules/SampleLibrary/stores';

import { type SoundPresetView as SoundPreset } from '../../../../../models/SoundPresetViewTypes';
import { type CrossKindSearchSection, type SearchKind } from '../buildSearchSections';
import { CrossKindSearchView, type CrossKindSearchViewProps } from '../CrossKindSearchView';

type LibrarySample = LibraryState['samples'][number];

function makePreset(id: string, name: string, category: SoundPreset['category'] = 'pad'): SoundPreset {
    return {
        id,
        name,
        category,
        description: '',
        trackKind: 'midi',
        devices: [],
        tags: [],
        author: 'Sourdaw',
        isFactory: true,
    };
}

function makeSample(id: string, displayName: string): LibrarySample {
    return {
        id,
        libraryRootId: 'root-1',
        relativePath: `Loops/${displayName}.wav`,
        displayName,
        ext: 'wav',
        folder: 'Loops',
        sync: { exists: true, status: 'analyzed' },
        format: { durationSec: 7 },
        tags: [],
        favorite: false,
    };
}

function renderSearchView(overrides: Partial<CrossKindSearchViewProps> = {}) {
    const props: CrossKindSearchViewProps = {
        query: 'warm',
        sections: [],
        activeIndex: 0,
        expandedKinds: new Set<SearchKind>(),
        selectedTrackName: 'Rolling Bass',
        onExpandKind: vi.fn(),
        onActivateItem: vi.fn(),
        onToggleSamplePreview: vi.fn(),
        readSamplePeaks: () => undefined,
        isSamplePlaying: () => false,
        ...overrides,
    };
    return render(<CrossKindSearchView {...props} />);
}

describe('CrossKindSearchView', () => {
    it('renders per-kind headings with right-aligned counts', () => {
        const sections: CrossKindSearchSection[] = [
            {
                kind: 'instruments',
                heading: 'Instruments',
                totalCount: 2,
                items: [
                    {
                        kind: 'instrument-preset',
                        id: 'instrument-preset:p1',
                        preset: makePreset('p1', 'Warm Pad'),
                        label: 'Warm Pad',
                        subtitle: 'Pad',
                        icon: Cloud,
                    },
                    {
                        kind: 'instrument-preset',
                        id: 'instrument-preset:p2',
                        preset: makePreset('p2', 'Warm Rhodes', 'keys'),
                        label: 'Warm Rhodes',
                        subtitle: 'Keys',
                        icon: Cloud,
                    },
                ],
            },
            {
                kind: 'effects',
                heading: 'Effects',
                totalCount: 1,
                items: [
                    {
                        kind: 'fx-preset',
                        id: 'fx-preset:fx1',
                        preset: makePreset('fx1', 'Warm Overdrive', 'fx'),
                        label: 'Warm Overdrive',
                        subtitle: 'Effect chain',
                        icon: Sparkles,
                    },
                ],
            },
            {
                kind: 'plugins',
                heading: 'Plugins',
                totalCount: 1,
                items: [
                    {
                        kind: 'external-plugin',
                        id: 'external-plugin:ext1',
                        pluginId: 'ext1',
                        label: 'Warmline Tape',
                        subtitle: 'CLAP, Ashmoor Audio',
                    },
                ],
            },
            {
                kind: 'samples',
                heading: 'Samples',
                totalCount: 1,
                items: [
                    {
                        kind: 'library-sample',
                        id: 'library-sample:s1',
                        sample: makeSample('s1', 'Warm Sub Loop'),
                        label: 'Warm Sub Loop',
                        bpm: 132,
                        musicalKey: 'Fm',
                        durationText: '0:07',
                        favorite: true,
                        songFit: { tempoFits: true, keyFits: true },
                    },
                ],
            },
        ];

        renderSearchView({ sections });

        const instrumentsGroup = screen.getByRole('group', { name: 'Instruments' });
        const effectsGroup = screen.getByRole('group', { name: 'Effects' });
        const pluginsGroup = screen.getByRole('group', { name: 'Plugins' });
        const samplesGroup = screen.getByRole('group', { name: 'Samples' });

        expect(within(instrumentsGroup).getByText('2')).toBeInTheDocument();
        expect(within(effectsGroup).getByText('1')).toBeInTheDocument();
        expect(within(pluginsGroup).getByText('1')).toBeInTheDocument();
        expect(within(samplesGroup).getByText('1')).toBeInTheDocument();
    });

    it('highlights the active row with load hint and shows subtitle on inactive rows', () => {
        const sections: CrossKindSearchSection[] = [
            {
                kind: 'instruments',
                heading: 'Instruments',
                totalCount: 2,
                items: [
                    {
                        kind: 'instrument-preset',
                        id: 'instrument-preset:p1',
                        preset: makePreset('p1', 'Warm Pad'),
                        label: 'Warm Pad',
                        subtitle: 'Pad',
                        icon: Cloud,
                    },
                    {
                        kind: 'instrument-preset',
                        id: 'instrument-preset:p2',
                        preset: makePreset('p2', 'Warm Rhodes', 'keys'),
                        label: 'Warm Rhodes',
                        subtitle: 'Keys',
                        icon: Cloud,
                    },
                ],
            },
            {
                kind: 'plugins',
                heading: 'Plugins',
                totalCount: 1,
                items: [
                    {
                        kind: 'external-plugin',
                        id: 'external-plugin:ext1',
                        pluginId: 'ext1',
                        label: 'Warmline Tape',
                        subtitle: 'CLAP, Ashmoor Audio',
                    },
                ],
            },
        ];

        renderSearchView({ sections, activeIndex: 0, selectedTrackName: 'Rolling Bass' });

        const activeRow = screen.getByRole('button', { name: 'Warm Pad' });
        const inactivePreset = screen.getByRole('button', { name: 'Warm Rhodes' });
        const inactivePlugin = screen.getByRole('button', { name: 'Warmline Tape' });

        expect(activeRow).toHaveAttribute('data-active', 'true');
        expect(activeRow).toHaveTextContent('Enter: load onto Rolling Bass');
        expect(inactivePreset).not.toHaveAttribute('data-active');
        expect(inactivePreset).toHaveTextContent('Keys');
        expect(inactivePlugin).toHaveTextContent('CLAP, Ashmoor Audio');
    });

    it('renders "Show all N" when a group has more than 6 matches and expands when clicked', () => {
        const samplesSection: CrossKindSearchSection = {
            kind: 'samples',
            heading: 'Samples',
            totalCount: 9,
            items: Array.from({ length: 9 }, (_, index) => ({
                kind: 'library-sample' as const,
                id: `library-sample:s-${index}`,
                sample: makeSample(`s-${index}`, `Warm Sample ${index + 1}`),
                label: `Warm Sample ${index + 1}`,
                durationText: '0:07',
                favorite: false,
                songFit: { tempoFits: false, keyFits: false },
            })),
        };
        const onExpandKind = vi.fn();
        const { rerender } = renderSearchView({ sections: [samplesSection], onExpandKind });

        const samplesGroup = screen.getByRole('group', { name: 'Samples' });
        expect(within(samplesGroup).queryByText('Warm Sample 7')).not.toBeInTheDocument();

        const showAllButton = within(samplesGroup).getByRole('button', { name: 'Show all 9' });
        fireEvent.click(showAllButton);
        expect(onExpandKind).toHaveBeenCalledExactlyOnceWith('samples');

        rerender(
            <CrossKindSearchView
                query="warm"
                sections={[samplesSection]}
                activeIndex={0}
                expandedKinds={new Set<SearchKind>(['samples'])}
                selectedTrackName="Rolling Bass"
                onExpandKind={onExpandKind}
                onActivateItem={vi.fn()}
                onToggleSamplePreview={vi.fn()}
                readSamplePeaks={() => undefined}
                isSamplePlaying={() => false}
            />
        );

        expect(screen.getByText('Warm Sample 9')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Show all 9' })).not.toBeInTheDocument();
    });

    it('renders an empty state when there are zero matches across all kinds', () => {
        renderSearchView({ query: 'nonexistent', sections: [] });
        expect(screen.getByText('No results for "nonexistent".')).toBeInTheDocument();
    });

    it('renders sample rows with BPM, key, duration, and waveform SVG when peaks are present', () => {
        const samplesSection: CrossKindSearchSection = {
            kind: 'samples',
            heading: 'Samples',
            totalCount: 2,
            items: [
                {
                    kind: 'library-sample',
                    id: 'library-sample:s1',
                    sample: makeSample('s1', 'Warm Sub Loop'),
                    label: 'Warm Sub Loop',
                    bpm: 132,
                    musicalKey: 'Fm',
                    durationText: '0:07',
                    favorite: true,
                    songFit: { tempoFits: true, keyFits: true },
                },
                {
                    kind: 'library-sample',
                    id: 'library-sample:s2',
                    sample: makeSample('s2', 'Warm Hall Tail'),
                    label: 'Warm Hall Tail',
                    durationText: '0:09',
                    favorite: false,
                    songFit: { tempoFits: false, keyFits: false },
                },
            ],
        };

        renderSearchView({
            sections: [samplesSection],
            readSamplePeaks: (item) => (item.sample.id === 's1' ? [0.2, 0.8, 0.4] : undefined),
        });

        const loopButton = screen.getByRole('button', { name: 'Warm Sub Loop' });
        const tailButton = screen.getByRole('button', { name: 'Warm Hall Tail' });

        expect(loopButton).toHaveTextContent('132');
        expect(loopButton).toHaveTextContent('Fm');
        expect(loopButton).toHaveTextContent('0:07');
        expect(loopButton.querySelector('svg path')).not.toBeNull();
        expect(tailButton).toHaveTextContent('0:09');
        expect(tailButton.querySelector('svg')).toBeNull();
    });
});
