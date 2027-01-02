import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { type SoundPresetView } from '../../../models/SoundPresetViewTypes';
import { Sidebar } from '../Sidebar';

const catalogMocks = vi.hoisted(() => ({
    getPlatformPlugins: vi.fn(),
    getFactoryPresets: vi.fn(),
    getUserPresets: vi.fn(),
}));

const commandMocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn(),
}));

vi.mock('../../hooks/useTracks', () => ({
    useTracks: () => ({
        tracks: [],
        selectedTrackId: null,
    }),
}));

vi.mock('../../hooks/usePreviewAudio', () => ({
    usePreviewAudio: () => ({
        playingId: null,
        play: vi.fn(),
        playTone: vi.fn(),
        playFile: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn(),
    }),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    getPlatformPlugins: catalogMocks.getPlatformPlugins,
    getFactoryPresets: catalogMocks.getFactoryPresets,
    getUserPresets: catalogMocks.getUserPresets,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: commandMocks.executeUserAppAction,
}));

const mockPlugins = [
    {
        id: 'builtin-eq',
        name: 'EQ',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        parameters: [],
        hasCustomUI: false,
    },
];

const synthPreset: SoundPresetView = {
    id: 'preset-warm-synth',
    name: 'Warm Lead',
    category: 'synth',
    description: 'Warm analog synth lead',
    trackKind: 'midi',
    devices: [{ type: 'builtin-synth', name: 'Synth', parameterValues: {} }],
    tags: ['warm'],
    author: 'Sourdaw',
    isFactory: true,
};

const renderBrowser = () =>
    render(
        <TooltipProvider>
            <Sidebar />
        </TooltipProvider>
    );

describe('Sidebar route focus across browser tabs', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        catalogMocks.getPlatformPlugins.mockReturnValue(mockPlugins);
        catalogMocks.getFactoryPresets.mockReturnValue([]);
        catalogMocks.getUserPresets.mockReturnValue([]);
    });

    it('returns focus to the Effects opener after a tab switch and a later Back uses its new opener', () => {
        renderBrowser();

        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        const opener = screen.getByRole('button', { name: 'EQ & Filter' });
        opener.focus();
        fireEvent.click(opener);
        expect(screen.getByRole('button', { name: 'EQ & Filter, back' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('tab', { name: 'Instruments' }));
        expect(screen.getByRole('button', { name: /^My Presets/ })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /back$/i })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        expect(screen.getByRole('button', { name: 'EQ & Filter, back' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'EQ & Filter, back' }));
        expect(screen.getByRole('button', { name: 'EQ & Filter' })).toHaveFocus();

        const nextOpener = screen.getByRole('button', { name: 'MIDI Effects' });
        nextOpener.focus();
        fireEvent.click(nextOpener);
        fireEvent.click(screen.getByRole('tab', { name: 'Instruments' }));
        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        fireEvent.click(screen.getByRole('button', { name: 'MIDI Effects, back' }));
        expect(screen.getByRole('button', { name: 'MIDI Effects' })).toHaveFocus();
    });

    it('returns focus to the Instruments My Presets opener after a tab switch', () => {
        renderBrowser();

        const opener = screen.getByRole('button', { name: /^My Presets/ });
        opener.focus();
        fireEvent.click(opener);
        expect(screen.getByRole('button', { name: 'My Presets, back' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        expect(screen.getByRole('button', { name: 'EQ & Filter' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /back$/i })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('tab', { name: 'Instruments' }));
        expect(screen.getByRole('button', { name: 'My Presets, back' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'My Presets, back' }));
        expect(screen.getByRole('button', { name: /^My Presets/ })).toHaveFocus();
    });

    it('focuses search input without selection on keyboard Back from Instruments Synth with active search', () => {
        catalogMocks.getFactoryPresets.mockReturnValue([synthPreset]);
        renderBrowser();

        fireEvent.click(screen.getByRole('button', { name: /^Synth/ }));
        const searchInput = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search browser' });
        fireEvent.change(searchInput, { target: { value: 'warm' } });
        searchInput.setSelectionRange(0, 4);

        const backButton = screen.getByRole('button', { name: 'Synth, back' });
        backButton.focus();
        fireEvent.click(backButton, { detail: 0 });

        expect(screen.queryByRole('button', { name: 'Synth, back' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Synth/ })).not.toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Instruments' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Warm Lead' })).toBeInTheDocument();
        expect(searchInput).toHaveValue('warm');
        expect(searchInput).toHaveFocus();
        expect(searchInput.selectionStart).toBe(4);
        expect(searchInput.selectionEnd).toBe(4);
    });

    it('focuses the search input without selection on keyboard Back from My Presets with active search', () => {
        renderBrowser();

        fireEvent.click(screen.getByRole('button', { name: /^My Presets/ }));
        const searchInput = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search browser' });
        fireEvent.change(searchInput, { target: { value: 'warm' } });
        searchInput.setSelectionRange(0, 4);

        const backButton = screen.getByRole('button', { name: 'My Presets, back' });
        backButton.focus();
        fireEvent.click(backButton, { detail: 0 });

        expect(screen.queryByRole('button', { name: 'My Presets, back' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^My Presets/ })).not.toBeInTheDocument();
        expect(screen.getByText('No results for "warm".')).toBeInTheDocument();
        expect(searchInput).toHaveValue('warm');
        expect(searchInput).toHaveFocus();
        expect(searchInput.selectionStart).toBe(4);
        expect(searchInput.selectionEnd).toBe(4);
    });

    it('does not move focus into the search input on pointer Back from My Presets with active search', () => {
        renderBrowser();

        fireEvent.click(screen.getByRole('button', { name: /^My Presets/ }));
        const searchInput = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search browser' });
        fireEvent.change(searchInput, { target: { value: 'warm' } });

        const backButton = screen.getByRole('button', { name: 'My Presets, back' });
        backButton.focus();
        fireEvent.click(backButton, { detail: 1 });

        expect(screen.queryByRole('button', { name: 'My Presets, back' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^My Presets/ })).not.toBeInTheDocument();
        expect(screen.getByText('No results for "warm".')).toBeInTheDocument();
        expect(searchInput).toHaveValue('warm');
        expect(searchInput).not.toHaveFocus();
    });

    it('returns focus to the My Presets opener on keyboard Back when search is whitespace-only', () => {
        renderBrowser();

        fireEvent.click(screen.getByRole('button', { name: /^My Presets/ }));
        const searchInput = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search browser' });
        fireEvent.change(searchInput, { target: { value: '   ' } });

        const backButton = screen.getByRole('button', { name: 'My Presets, back' });
        backButton.focus();
        fireEvent.click(backButton, { detail: 0 });

        expect(searchInput).not.toHaveFocus();
        expect(screen.getByRole('button', { name: /^My Presets/ })).toHaveFocus();
    });

    it('focuses search input without selection on keyboard Back from Effects EQ & Filter with active search', () => {
        renderBrowser();

        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        fireEvent.click(screen.getByRole('button', { name: 'EQ & Filter' }));
        const searchInput = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search browser' });
        fireEvent.change(searchInput, { target: { value: 'eq' } });
        searchInput.setSelectionRange(0, 2);

        const backButton = screen.getByRole('button', { name: 'EQ & Filter, back' });
        backButton.focus();
        fireEvent.click(backButton, { detail: 0 });

        expect(screen.queryByRole('button', { name: 'EQ & Filter, back' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'EQ & Filter' })).not.toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Effects' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'EQ' })).toBeInTheDocument();
        expect(searchInput).toHaveValue('eq');
        expect(searchInput).toHaveFocus();
        expect(searchInput.selectionStart).toBe(2);
        expect(searchInput.selectionEnd).toBe(2);
    });

    it('does not move focus into the search input on pointer Back from Effects EQ & Filter with active search', () => {
        renderBrowser();

        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        fireEvent.click(screen.getByRole('button', { name: 'EQ & Filter' }));
        const searchInput = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search browser' });
        fireEvent.change(searchInput, { target: { value: 'eq' } });

        const backButton = screen.getByRole('button', { name: 'EQ & Filter, back' });
        backButton.focus();
        fireEvent.click(backButton, { detail: 1 });

        expect(screen.queryByRole('button', { name: 'EQ & Filter, back' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'EQ & Filter' })).not.toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Effects' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'EQ' })).toBeInTheDocument();
        expect(searchInput).toHaveValue('eq');
        expect(searchInput).not.toHaveFocus();
    });

    it('keeps focus in the empty search input when Escape clears search after keyboard Back', () => {
        renderBrowser();

        fireEvent.click(screen.getByRole('button', { name: /^My Presets/ }));
        const searchInput = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search browser' });
        fireEvent.change(searchInput, { target: { value: 'warm' } });

        const backButton = screen.getByRole('button', { name: 'My Presets, back' });
        backButton.focus();
        fireEvent.click(backButton, { detail: 0 });
        expect(searchInput).toHaveFocus();

        fireEvent.keyDown(searchInput, { key: 'Escape' });

        expect(searchInput).toHaveValue('');
        expect(screen.getByRole('button', { name: /^My Presets/ })).toBeInTheDocument();
        expect(searchInput).toHaveFocus();
    });

    it('scopes return focus and search Back focus to the owning panel when two Sidebars are mounted', () => {
        render(
            <TooltipProvider>
                <Sidebar />
                <Sidebar />
            </TooltipProvider>
        );
        const panels = screen.getAllByRole('complementary', { name: 'Browser panel' });
        const [firstPanel, secondPanel] = panels;
        if (!firstPanel || !secondPanel) {
            throw new Error(`Expected 2 browser panels, got ${panels.length}`);
        }

        fireEvent.click(within(secondPanel).getByRole('button', { name: /^My Presets/ }));
        const nonSearchBack = within(secondPanel).getByRole('button', { name: 'My Presets, back' });
        nonSearchBack.focus();
        fireEvent.click(nonSearchBack, { detail: 0 });

        expect(within(secondPanel).getByRole('button', { name: /^My Presets/ })).toHaveFocus();
        expect(within(firstPanel).getByRole('button', { name: /^My Presets/ })).not.toHaveFocus();

        fireEvent.click(within(secondPanel).getByRole('button', { name: /^My Presets/ }));
        const secondSearch = within(secondPanel).getByRole<HTMLInputElement>('searchbox', { name: 'Search browser' });
        const firstSearch = within(firstPanel).getByRole<HTMLInputElement>('searchbox', { name: 'Search browser' });
        fireEvent.change(secondSearch, { target: { value: 'warm' } });

        const searchBack = within(secondPanel).getByRole('button', { name: 'My Presets, back' });
        searchBack.focus();
        fireEvent.click(searchBack, { detail: 0 });

        expect(within(secondPanel).getByText('No results for "warm".')).toBeInTheDocument();
        expect(secondSearch).toHaveFocus();
        expect(firstSearch).not.toHaveFocus();
    });

    it('focuses the active tab when the opener row is absent on a non-search return', () => {
        catalogMocks.getFactoryPresets.mockReturnValue([synthPreset]);
        renderBrowser();

        const opener = screen.getByRole('button', { name: /^Synth/ });
        opener.focus();
        fireEvent.click(opener);
        expect(screen.getByRole('button', { name: 'Synth, back' })).toBeInTheDocument();

        // Switching tabs unmounts InstrumentsTab so the remount reads the updated catalog.
        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        catalogMocks.getFactoryPresets.mockReturnValue([]);
        fireEvent.click(screen.getByRole('tab', { name: 'Instruments' }));

        const backButton = screen.getByRole('button', { name: 'Synth, back' });
        backButton.focus();
        fireEvent.click(backButton, { detail: 0 });

        expect(screen.queryByRole('button', { name: /^Synth/ })).not.toBeInTheDocument();
        expect(screen.getByRole('tab', { name: 'Instruments' })).toHaveFocus();
        expect(screen.getByRole('searchbox', { name: 'Search browser' })).not.toHaveFocus();
    });
});
