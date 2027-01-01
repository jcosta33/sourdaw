import { describe, it, expect } from 'vitest';

import { type CommandEntry } from '../../models/CommandEntry';
import {
    discoverCommands,
    fuzzyMatch,
    groupSearchResults,
    searchCommands,
    updateRecentCommandIds,
} from '../CommandSearch';

type TestCommandEntry = CommandEntry<() => void>;

function entry(overrides: Partial<TestCommandEntry>): TestCommandEntry {
    return {
        id: 'id',
        label: 'Label',
        description: 'Description',
        category: 'Category',
        action: () => {},
        ...overrides,
    };
}

describe('fuzzyMatch', () => {
    it('should return true only when every query character appears in order in the text', () => {
        expect(fuzzyMatch('abc', 'aXbXc')).toBe(true);
        expect(fuzzyMatch('abc', 'cba')).toBe(false);
        expect(fuzzyMatch('foo', 'fuzzy food')).toBe(true);
    });

    it('should be case-insensitive', () => {
        expect(fuzzyMatch('Ab', 'aabb')).toBe(true);
    });

    it('should return true for an empty query', () => {
        expect(fuzzyMatch('', 'anything')).toBe(true);
    });
});

describe('searchCommands', () => {
    const registry: TestCommandEntry[] = [
        entry({ id: '1', label: 'Add Track', description: 'Create a track', category: 'Track' }),
        entry({ id: '2', label: 'Export', description: 'Save project', category: 'Project' }),
    ];

    it('should return the full registry when the query is empty or whitespace-only', () => {
        expect(searchCommands(registry, '')).toBe(registry);
        expect(searchCommands(registry, '   ')).toBe(registry);
    });

    it('should match against label, description, or category', () => {
        expect(searchCommands(registry, 'add')).toHaveLength(1);
        expect(searchCommands(registry, 'add')[0]!.id).toBe('1');

        expect(searchCommands(registry, 'save')).toHaveLength(1);
        expect(searchCommands(registry, 'save')[0]!.id).toBe('2');

        expect(searchCommands(registry, 'proj')).toHaveLength(1);
        expect(searchCommands(registry, 'proj')[0]!.id).toBe('2');
    });

    it('should return an empty array when nothing matches', () => {
        expect(searchCommands(registry, 'zzzz')).toEqual([]);
    });

    it('excludes weak subsequence fuzzy matches when strong matches exist', () => {
        const quantizeRegistry = [
            entry({
                id: 'analyze',
                label: 'Analyze Mix',
                description: 'Run frequency and level analysis on the mix',
                category: 'AI',
            }),
            entry({ id: 'elastic', label: 'Elastic: Quantize Selected Clip', description: 'Quantize audio' }),
            entry({ id: 'notes', label: 'Quantize Notes', description: 'Quantize MIDI notes' }),
            entry({ id: 'audio', label: 'Audio Quantize', description: 'Quantize audio' }),
        ];

        expect(searchCommands(quantizeRegistry, 'quant').map((command) => command.id)).toEqual([
            'notes',
            'elastic',
            'audio',
        ]);
    });

    it('ranks exact, prefix, substring, description, and category matches while excluding weak fuzzy matches', () => {
        const rankedRegistry = [
            entry({ id: 'fuzzy', label: 'Q-U-A-N-T-I-Z-E', description: 'Nothing relevant' }),
            entry({ id: 'category', label: 'Settings', description: 'Nothing relevant', category: 'Quantize' }),
            entry({ id: 'description', label: 'Settings', description: 'Open quantize settings' }),
            entry({ id: 'substring', label: 'Elastic Quantize', description: 'Nothing relevant' }),
            entry({ id: 'prefix', label: 'Quantize Notes', description: 'Nothing relevant' }),
            entry({ id: 'exact', label: 'Quantize', description: 'Nothing relevant' }),
        ];

        expect(searchCommands(rankedRegistry, 'quantize').map((command) => command.id)).toEqual([
            'exact',
            'prefix',
            'substring',
            'description',
            'category',
        ]);
    });

    it('returns weak subsequence fuzzy matches only when no strong match exists', () => {
        const weakOnlyRegistry = [
            entry({ id: 'fuzzy-category', label: 'Other', description: 'Nothing', category: 'Q-U-A-N-T-I-Z-E' }),
            entry({ id: 'fuzzy-description', label: 'Other', description: 'Q-U-A-N-T-I-Z-E' }),
            entry({ id: 'fuzzy-label', label: 'Q-U-A-N-T-I-Z-E', description: 'Nothing' }),
        ];

        expect(searchCommands(weakOnlyRegistry, 'quantize').map((command) => command.id)).toEqual([
            'fuzzy-label',
            'fuzzy-description',
            'fuzzy-category',
        ]);
    });
});

describe('groupSearchResults', () => {
    it('groups ranked results once per category ordered by best match and preserves within-category order', () => {
        const ranked = [
            entry({ id: 'tool-automation', label: 'Automation Tool', category: 'Tools' }),
            entry({ id: 'scale-automation', label: 'Scale Automation', category: 'Automation' }),
            entry({ id: 'invert-automation', label: 'Invert Automation', category: 'Automation' }),
            entry({ id: 'toggle-automation-panel', label: 'Toggle Automation Panel', category: 'View' }),
            entry({ id: 'thin-automation', label: 'Thin Automation Points', category: 'Automation' }),
            entry({ id: 'auto-fix-mix', label: 'Auto-Fix Mix', category: 'AI' }),
        ];

        expect(
            groupSearchResults(ranked).map((group) => ({
                id: group.id,
                label: group.label,
                ids: group.entries.map((command) => command.id),
            }))
        ).toEqual([
            { id: 'category-Tools', label: 'Tools', ids: ['tool-automation'] },
            {
                id: 'category-Automation',
                label: 'Automation',
                ids: ['scale-automation', 'invert-automation', 'thin-automation'],
            },
            { id: 'category-View', label: 'View', ids: ['toggle-automation-panel'] },
            { id: 'category-AI', label: 'AI', ids: ['auto-fix-mix'] },
        ]);
    });

    it('returns an empty array when given no results', () => {
        expect(groupSearchResults([])).toEqual([]);
    });
});

describe('command discovery', () => {
    it('moves the latest execution to the front, deduplicates, and evicts the sixth distinct execution', () => {
        const recent = ['a', 'b', 'a', 'c', 'd', 'e', 'f'].reduce(
            (ids, id) => updateRecentCommandIds(ids, id),
            [] as string[]
        );

        expect(recent).toEqual(['f', 'e', 'd', 'c', 'a']);
        expect(recent).toHaveLength(5);
        expect(recent).not.toContain('b');
        expect(updateRecentCommandIds(recent, 'c')).toEqual(['c', 'f', 'e', 'd', 'a']);
    });

    it('groups a small applicable discovery set and orders recents before categories', () => {
        const registry = [
            entry({
                id: 'blocked',
                label: 'Blocked',
                category: 'Clip',
                getInapplicabilityReason: () => 'Select a clip.',
            }),
            entry({ id: 'play', label: 'Play', category: 'Transport' }),
            entry({ id: 'stop', label: 'Stop', category: 'Transport' }),
            entry({ id: 'save', label: 'Save', category: 'Project' }),
        ];

        expect(
            discoverCommands(registry, []).map((group) => [group.label, group.entries.map((command) => command.id)])
        ).toEqual([
            ['Transport', ['play']],
            ['Project', ['save']],
            ['Clip', ['blocked']],
        ]);
        expect(discoverCommands(registry, ['save', 'missing', 'play'])[0]).toMatchObject({
            label: 'Recent',
            entries: [{ id: 'save' }, { id: 'play' }],
        });
    });

    it('uses the supplied snapshot context when deciding discovery order', () => {
        const registry = [
            entry({
                id: 'clip',
                category: 'Clip',
                getInapplicabilityReason: (context) =>
                    context?.selectedClipType === 'midi' ? null : 'Select a MIDI clip.',
            }),
            entry({ id: 'play', category: 'Transport' }),
        ];
        const context = {
            selectedClipId: 'midi',
            selectedClipIds: ['midi'],
            selectedClipType: 'midi' as const,
            automationTarget: { status: 'unavailable' as const, reason: 'Select a track first.' as const },
        };
        expect(discoverCommands(registry, [], context).map((group) => group.entries[0]!.id)).toEqual(['clip', 'play']);
        expect(discoverCommands(registry, []).map((group) => group.entries[0]!.id)).toEqual(['play', 'clip']);
    });

    it('caps discovery at eight categories with every applicable command ahead of gated commands', () => {
        const gated = () => 'Select a clip first.';
        const registry = [
            entry({ id: 'gated-clip', category: 'Clip', getInapplicabilityReason: gated }),
            entry({ id: 'play', category: 'Transport' }),
            entry({ id: 'gated-midi', category: 'MIDI', getInapplicabilityReason: gated }),
            entry({ id: 'save', category: 'Project' }),
            entry({ id: 'zoom', category: 'View' }),
            entry({ id: 'add-track', category: 'Track' }),
            entry({ id: 'undo', category: 'Edit' }),
            entry({ id: 'automation', category: 'Automation' }),
            entry({ id: 'browser', category: 'Browser' }),
            entry({ id: 'mixer', category: 'Mixer' }),
        ];

        const groups = discoverCommands(registry, []);

        expect(groups).toHaveLength(8);
        expect(groups.map((group) => group.entries[0]!.id)).toEqual([
            'play',
            'save',
            'zoom',
            'add-track',
            'undo',
            'automation',
            'browser',
            'mixer',
        ]);
    });
});
