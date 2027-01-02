import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { decodeAudioFileBuffer } from '#/modules/AudioEngine/useCases';
import { defaultLibraryState, libraryStore } from '#/modules/SampleLibrary/stores';
import { searchSamples } from '#/modules/SampleLibrary/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { useTracks } from '../../hooks/useTracks';
import { Sidebar } from '../Sidebar';

const previewStop = vi.hoisted(() => vi.fn());
const executeAddDeviceActionMock = vi.hoisted(() =>
    vi.fn().mockResolvedValue({ status: 'applied', deviceId: 'device-1' })
);

// Mock hooks
vi.mock('../../hooks/useTracks', () => ({
    useTracks: vi.fn(() => ({
        tracks: [],
        selectedTrackId: null,
    })),
}));

vi.mock('../../hooks/usePreviewAudio', () => ({
    usePreviewAudio: vi.fn(() => ({
        play: vi.fn(),
        stop: previewStop,
    })),
}));

const mockPlatformPlugins = [
    {
        id: 'p1',
        name: 'Reverb Hall',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        parameters: [],
        hasCustomUI: false,
    },
    {
        id: 'p2',
        name: 'Delay Line',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'effect',
        parameters: [],
        hasCustomUI: false,
    },
    {
        id: 'p3',
        name: 'Grain Synth',
        vendor: 'Sourdaw',
        format: 'builtin',
        category: 'instrument',
        parameters: [],
        hasCustomUI: false,
    },
];

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    getPlatformPlugins: vi.fn(() => mockPlatformPlugins),
    getFactoryPresets: vi.fn(() => []),
    getUserPresets: vi.fn(() => []),
    executeAddDeviceAction: executeAddDeviceActionMock,
}));
// Mock child components
vi.mock('../Sidebar/InstrumentsTab', () => ({
    InstrumentsTab: ({
        favorites,
        onToggleFavorite,
    }: {
        favorites: Set<unknown>;
        onToggleFavorite: (id: string) => void;
    }) => (
        <div
            data-testid="instruments-tab"
            data-favorites={Array.from(favorites, (favorite) => String(favorite)).join('|')}
        >
            Instruments
            <button type="button" onClick={() => onToggleFavorite('instrument-1')}>
                toggle favorite
            </button>
        </div>
    ),
}));

vi.mock('../Sidebar/EffectsTab', () => ({
    EffectsTab: ({
        plugins,
        currentRoute,
        pushRoute,
    }: {
        plugins: { name: string }[];
        currentRoute: { title: string };
        pushRoute: (route: { id: string; title: string }) => void;
    }) => (
        <div
            data-testid="effects-tab"
            data-plugin-names={plugins.map((plugin) => plugin.name).join('|')}
            data-route-title={currentRoute.title}
        >
            Effects
            <button type="button" onClick={() => pushRoute({ id: 'effects-midifx', title: 'MIDI Effects' })}>
                open category
            </button>
        </div>
    ),
}));

vi.mock('../Sidebar/SamplesTab', () => ({
    SamplesTab: ({ samples, status }: { samples: unknown[]; status: string }) => (
        <div data-testid="samples-tab" data-status={status}>
            {samples.length} {samples.length === 1 ? 'sample' : 'samples'}
        </div>
    ),
}));

vi.mock('../Sidebar/MacrosPanel', () => ({
    MacrosPanel: () => <div data-testid="macros-panel">Macros</div>,
}));

vi.mock('../Sidebar/ProjectTab', () => ({
    ProjectTab: () => <div data-testid="project-tab">Project</div>,
}));

vi.mock('#/modules/SampleLibrary/presentations/views', () => ({
    LibraryBrowser: () => <div data-testid="library-browser">Library Browser</div>,
    LibrarySourceBpmDraftsProvider: ({ children }: { children: React.ReactNode }) => children,
}));

const audioEngineMocks = vi.hoisted(() => {
    const decodeImportedFile = async (_file: File) => ({ duration: 1.5 });
    return { decodeImportedFile, decode: vi.fn(decodeImportedFile) };
});

const importedRows = vi.hoisted(() => [] as { id: string; filename: string; durationSeconds: number }[]);
vi.mock('#/modules/SampleLibrary/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/SampleLibrary/useCases')>()),
    importedSampleLibrary: () => ({
        list: async () => ({ rows: [...importedRows], unreadableCount: 0 }),
        import: async (file: File, durationSeconds: number) => {
            const row = { id: `imported:${file.name}`, filename: file.name, durationSeconds };
            importedRows.push(row);
            return row;
        },
    }),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    decodeAudioFileBuffer: audioEngineMocks.decode,
}));

describe('Sidebar panel search on the Library Folders view', () => {
    const panelField = (): HTMLElement => screen.getByPlaceholderText(/Search/);

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(useTracks).mockReturnValue({ tracks: [], selectedTrackId: null });
        act(() => {
            searchSamples('');
        });
    });

    it('sends what is typed in the one field to the library search', () => {
        render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name: 'Library' }));

        fireEvent.change(panelField(), { target: { value: 'kick' } });

        expect(libraryStore.value?.searchQuery).toBe('kick');
        expect(panelField()).toHaveValue('kick');
    });

    it('shows a query the library search receives from elsewhere in the field', () => {
        render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name: 'Library' }));

        act(() => {
            searchSamples('loop');
        });

        expect(panelField()).toHaveValue('loop');
    });

    it('clears the library search when the field is cleared with Escape', () => {
        render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name: 'Library' }));
        fireEvent.change(panelField(), { target: { value: 'kick' } });

        fireEvent.keyDown(panelField(), { key: 'Escape' });

        expect(libraryStore.value?.searchQuery).toBe('');
        expect(panelField()).toHaveValue('');
    });

    it('keeps one unified cross-kind search query across tabs and orders the active tab first', () => {
        const previousState = libraryStore.value;
        try {
            libraryStore.set({
                ...defaultLibraryState,
                samples: [
                    {
                        id: 'sample-reverb-1',
                        libraryRootId: 'root-1',
                        relativePath: 'FX/Reverb Tail.wav',
                        displayName: 'Reverb Tail',
                        ext: 'wav',
                        folder: 'FX',
                        sync: { exists: true, status: 'analyzed' },
                        format: { durationSec: 4 },
                        tags: [],
                        favorite: false,
                    },
                ],
            });
            render(<Sidebar />);
            fireEvent.click(screen.getByRole('tab', { name: 'Library' }));
            fireEvent.change(panelField(), { target: { value: 'reverb' } });

            const libraryOrder = screen.getAllByRole('group').map((group) => group.getAttribute('aria-label'));
            expect(libraryOrder).toEqual(['Samples', 'Effects']);

            fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
            expect(panelField()).toHaveValue('reverb');
            const effectsOrder = screen.getAllByRole('group').map((group) => group.getAttribute('aria-label'));
            expect(effectsOrder).toEqual(['Effects', 'Samples']);
        } finally {
            act(() => {
                libraryStore.set(previousState);
            });
        }
    });

    it('navigates cross-kind search with Up/Down, skips IME Enter, activates on Enter, and clears on Escape', () => {
        vi.mocked(useTracks).mockReturnValue({
            tracks: [
                {
                    id: 'track-1',
                    name: 'Lead',
                    kind: 'audio',
                    devices: [],
                } as unknown as ReturnType<typeof useTracks>['tracks'][number],
            ],
            selectedTrackId: 'track-1',
        });
        render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        fireEvent.change(panelField(), { target: { value: 'e' } });

        const firstRow = screen.getByRole('button', { name: 'Reverb Hall' });
        const secondRow = screen.getByRole('button', { name: 'Delay Line' });
        expect(firstRow).toHaveAttribute('data-active', 'true');
        expect(firstRow).toHaveTextContent('Enter: load onto Lead');

        fireEvent.keyDown(panelField(), { key: 'ArrowDown' });
        expect(secondRow).toHaveAttribute('data-active', 'true');
        expect(firstRow).not.toHaveAttribute('data-active');

        fireEvent.keyDown(panelField(), { key: 'Enter', isComposing: true, keyCode: 229 });
        expect(executeAddDeviceActionMock).not.toHaveBeenCalled();

        fireEvent.keyDown(panelField(), { key: 'Enter' });
        expect(executeAddDeviceActionMock).toHaveBeenCalledExactlyOnceWith('track-1', 'p2');

        fireEvent.keyDown(panelField(), { key: 'ArrowUp' });
        expect(firstRow).toHaveAttribute('data-active', 'true');

        fireEvent.keyDown(panelField(), { key: 'Escape' });
        expect(panelField()).toHaveValue('');
        expect(screen.getByTestId('effects-tab')).toBeInTheDocument();
    });

    it('leaves the library search alone while a view is open over the Library tab', () => {
        const { rerender } = render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name: 'Library' }));
        fireEvent.change(panelField(), { target: { value: 'kick' } });

        rerender(<Sidebar requestedTab="macros" />);
        expect(panelField()).toHaveValue('');
        fireEvent.change(panelField(), { target: { value: 'snare' } });

        expect(libraryStore.value?.searchQuery).toBe('kick');
    });

    it('keeps LibraryBrowser mounted when Library Folders searches with similar: prefix', () => {
        render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name: 'Library' }));

        fireEvent.change(panelField(), { target: { value: 'similar:sample-1' } });

        expect(screen.getByTestId('library-browser')).toBeInTheDocument();
        expect(libraryStore.value?.searchQuery).toBe('similar:sample-1');
    });

    it('keeps RailBackBar and category-scoped view when searching inside a drilled-in route', () => {
        render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        fireEvent.click(screen.getByRole('button', { name: 'open category' }));

        fireEvent.change(panelField(), { target: { value: 'yeast' } });

        expect(screen.getByRole('button', { name: 'MIDI Effects, back' })).toBeInTheDocument();
        expect(screen.getByTestId('effects-tab')).toBeInTheDocument();
    });
});

describe('Sidebar', () => {
    const importedOpusFile = (name: string): File =>
        new File([new Uint8Array([0])], name, { type: 'application/octet-stream' });

    const openImportedFileInput = async (): Promise<HTMLInputElement> => {
        fireEvent.click(screen.getByText('Library'));
        fireEvent.click(screen.getByText('Imported'));

        await waitFor(() => expect(screen.getByTestId('samples-tab')).toHaveAttribute('data-status', 'ready'));
        const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
        if (!fileInput) {
            throw new Error('Expected the Imported tab to render a file input');
        }
        return fileInput;
    };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(useTracks).mockReturnValue({ tracks: [], selectedTrackId: null });
        window.localStorage.clear();
        importedRows.length = 0;
        audioEngineMocks.decode.mockImplementation(audioEngineMocks.decodeImportedFile);
    });

    it('stops the active or preparing preview through the actual main-tab handler', () => {
        render(<Sidebar />);
        for (const name of ['Effects', 'Library', 'Instruments']) {
            fireEvent.click(screen.getByRole('tab', { name }));
            expect(previewStop).toHaveBeenCalledTimes(['Effects', 'Library', 'Instruments'].indexOf(name) + 1);
        }
    });

    it('stops an active or preparing preview when changing Library sections', () => {
        render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name: 'Library' }));
        previewStop.mockClear();
        fireEvent.click(screen.getByRole('tab', { name: 'Imported' }));
        expect(previewStop).toHaveBeenCalledOnce();
    });

    it('should render Instruments tab by default', () => {
        render(<Sidebar />);
        expect(screen.getByTestId('instruments-tab')).toBeInTheDocument();
    });

    it.each([
        { requestedTab: 'project' as const, title: 'Project Settings', contentTestId: 'project-tab' },
        { requestedTab: 'macros' as const, title: 'Macros', contentTestId: 'macros-panel' },
    ])('shows the $title view asked for from outside, stops the preview and reports it shown', (request) => {
        const onRequestedTabShown = vi.fn();
        const { rerender } = render(<Sidebar />);

        rerender(<Sidebar requestedTab={request.requestedTab} onRequestedTabShown={onRequestedTabShown} />);

        const panel = screen.getByRole('tabpanel', { name: request.title });
        expect(within(panel).getByTestId(request.contentTestId)).toBeInTheDocument();
        expect(screen.queryByTestId('instruments-tab')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: `${request.title}, back` })).toBeInTheDocument();
        expect(previewStop).toHaveBeenCalled();
        expect(onRequestedTabShown).toHaveBeenCalled();
    });

    it('returns from a view to the tab the user was on, shows its content and focuses that tab', () => {
        const { rerender } = render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        rerender(<Sidebar requestedTab="macros" />);
        expect(screen.queryByTestId('effects-tab')).not.toBeInTheDocument();

        const back = screen.getByRole('button', { name: 'Macros, back' });
        back.focus();
        fireEvent.click(back);

        const panel = screen.getByRole('tabpanel', { name: 'Effects' });
        expect(within(panel).getByTestId('effects-tab')).toBeInTheDocument();
        expect(screen.queryByTestId('macros-panel')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /back$/i })).not.toBeInTheDocument();
        expect(screen.getByRole('tab', { name: 'Effects' })).toHaveFocus();
    });

    it('keeps the open category when Back closes a view asked for over it', () => {
        const { rerender } = render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        fireEvent.click(screen.getByRole('button', { name: 'open category' }));

        rerender(<Sidebar requestedTab="macros" />);
        fireEvent.click(screen.getByRole('button', { name: 'Macros, back' }));

        expect(screen.queryByTestId('macros-panel')).not.toBeInTheDocument();
        expect(screen.getByTestId('effects-tab')).toHaveAttribute('data-route-title', 'MIDI Effects');
        expect(screen.getByRole('button', { name: 'MIDI Effects, back' })).toBeInTheDocument();
        expect(screen.getByRole('tab', { name: 'Effects' })).toHaveFocus();
    });

    it.each([
        { name: 'Instruments', contentTestId: 'instruments-tab' },
        { name: 'Effects', contentTestId: 'effects-tab' },
    ])('closes an open view when the $name tab is pressed', (tab) => {
        const { rerender } = render(<Sidebar />);
        rerender(<Sidebar requestedTab="macros" />);

        fireEvent.click(screen.getByRole('tab', { name: tab.name }));

        const panel = screen.getByRole('tabpanel', { name: tab.name });
        expect(within(panel).getByTestId(tab.contentTestId)).toBeInTheDocument();
        expect(screen.queryByTestId('macros-panel')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /back$/i })).not.toBeInTheDocument();
    });

    it.each(['Instruments', 'Effects'])('keeps the %s tab at the same edges while a search is typed', (name) => {
        render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name }));

        fireEvent.change(screen.getByPlaceholderText(/Search/), { target: { value: 'pad' } });

        const panel = screen.getByRole('tabpanel', { name });
        expect(panel).toHaveClass('pr-1.5');
        expect(panel).not.toHaveClass('pl-1');
    });

    it('should expose the sections as tabs that control a panel labelled by the selected tab', () => {
        render(<Sidebar />);

        const tablist = screen.getByRole('tablist', { name: 'Browser sections' });
        expect(
            within(tablist)
                .getAllByRole('tab')
                .map((tab) => tab.textContent)
        ).toEqual(['Instruments', 'Effects', 'Library']);
        const instruments = screen.getByRole('tab', { name: 'Instruments' });
        expect(instruments).toHaveAttribute('aria-selected', 'true');
        expect(instruments).toHaveAttribute('tabindex', '0');
        expect(screen.getByRole('tab', { name: 'Effects' })).toHaveAttribute('tabindex', '-1');

        const panel = screen.getByRole('tabpanel', { name: 'Instruments' });
        expect(instruments).toHaveAttribute('aria-controls', panel.id);

        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        expect(screen.getByRole('tabpanel', { name: 'Effects' })).toBeInTheDocument();
    });

    it('should move focus between sections with the arrow keys and select on activation only', () => {
        render(<Sidebar />);
        screen.getByRole('tab', { name: 'Instruments' }).focus();

        fireEvent.keyDown(screen.getByRole('tab', { name: 'Instruments' }), { key: 'ArrowRight' });

        expect(screen.getByRole('tab', { name: 'Effects' })).toHaveFocus();
        expect(screen.getByRole('tab', { name: 'Instruments' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.queryByTestId('effects-tab')).not.toBeInTheDocument();

        fireEvent.keyDown(screen.getByRole('tab', { name: 'Effects' }), { key: 'ArrowRight' });
        expect(screen.getByRole('tab', { name: 'Library' })).toHaveFocus();

        fireEvent.keyDown(screen.getByRole('tab', { name: 'Library' }), { key: 'ArrowRight' });
        expect(screen.getByRole('tab', { name: 'Instruments' })).toHaveFocus();
    });

    it('should expose the Library sub-sections as their own named tablist', () => {
        render(<Sidebar />);
        fireEvent.click(screen.getByRole('tab', { name: 'Library' }));

        const subTabs = within(screen.getByRole('tablist', { name: 'Library sections' })).getAllByRole('tab');
        expect(subTabs.map((tab) => tab.textContent)).toEqual(['Folders', 'Imported', 'Find']);
        expect(screen.getByRole('tab', { name: 'Folders' })).toHaveAttribute('aria-selected', 'true');

        fireEvent.click(screen.getByRole('tab', { name: 'Imported' }));
        expect(screen.getByRole('tab', { name: 'Imported' })).toHaveAttribute('aria-selected', 'true');
    });

    it('keeps the selected nested Library tab focused across fill and non-fill layouts', () => {
        const previousState = libraryStore.value;
        try {
            libraryStore.set({
                ...defaultLibraryState,
                roots: [
                    {
                        id: 'sidebar-root',
                        name: 'Samples',
                        provider: 'desktop',
                        rootRef: '/Users/jose/Samples',
                        connectedAt: 0,
                        status: 'ready',
                        fileCount: 1,
                        settings: { recursive: true },
                    },
                ],
            });
            render(<Sidebar />);
            fireEvent.click(screen.getByRole('tab', { name: 'Library' }));

            const importedTab = screen.getByRole('tab', { name: 'Imported' });
            importedTab.focus();
            fireEvent.click(importedTab);

            expect(screen.getByRole('tab', { name: 'Imported' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByRole('tab', { name: 'Imported' })).toHaveFocus();

            const foldersTab = screen.getByRole('tab', { name: 'Folders' });
            foldersTab.focus();
            fireEvent.click(foldersTab);

            expect(screen.getByRole('tab', { name: 'Folders' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByRole('tab', { name: 'Folders' })).toHaveFocus();
            // A connected folder still fills the panel, which keeps the player at its bottom.
            const fillsPanel = screen.getByRole('tabpanel', { name: 'Library' });
            expect(fillsPanel).toHaveClass('flex', 'h-full', 'min-h-0', 'flex-col');

            const findTab = screen.getByRole('tab', { name: 'Find' });
            findTab.focus();
            fireEvent.click(findTab);

            expect(screen.getByRole('tab', { name: 'Find' })).toHaveFocus();
            expect(screen.getByRole('tabpanel', { name: 'Library' })).not.toHaveClass('flex-col');
        } finally {
            act(() => {
                libraryStore.set(previousState);
            });
        }
    });

    it('should drop malformed stored favorite entries before tab props receive favorites', () => {
        window.localStorage.setItem(
            'sourdaw-favorites',
            JSON.stringify(['valid-favorite', 42, null, { id: 'object-favorite' }, false])
        );

        render(<Sidebar />);

        expect(screen.getByTestId('instruments-tab')).toHaveAttribute('data-favorites', 'valid-favorite');
    });

    it('should switch to Effects tab when clicked', () => {
        render(<Sidebar />);
        const effectsButton = screen.getByText('Effects');
        fireEvent.click(effectsButton);
        expect(screen.getByTestId('effects-tab')).toBeInTheDocument();
    });

    it('should switch to Library tab when clicked', () => {
        render(<Sidebar />);
        const libraryButton = screen.getByText('Library');
        fireEvent.click(libraryButton);
        expect(screen.getByTestId('library-browser')).toBeInTheDocument();
    });

    it('should show search input', () => {
        render(<Sidebar />);
        expect(screen.getByPlaceholderText(/Search/)).toBeInTheDocument();
    });

    it('offers the search field with no close key beside it', () => {
        render(<Sidebar />);

        expect(screen.queryByRole('button', { name: 'Close browser' })).not.toBeInTheDocument();
        expect(screen.getByRole('searchbox', { name: 'Search browser' })).toBeInTheDocument();
    });

    it('filters matching effects in unified cross-kind search and restores EffectsTab when cleared', () => {
        render(<Sidebar />);
        fireEvent.click(screen.getByText('Effects'));

        const searchInput = screen.getByPlaceholderText(/Search/);
        fireEvent.change(searchInput, { target: { value: 'REVERB' } });

        expect(screen.getByRole('button', { name: 'Reverb Hall' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Delay Line' })).not.toBeInTheDocument();

        fireEvent.change(searchInput, { target: { value: '' } });
        expect(screen.getByTestId('effects-tab')).toHaveAttribute(
            'data-plugin-names',
            'Reverb Hall|Delay Line|Grain Synth'
        );
    });

    it('should pass through all platform plugins to the effects tab when the search query is blank', () => {
        render(<Sidebar />);
        fireEvent.click(screen.getByText('Effects'));

        expect(screen.getByTestId('effects-tab')).toHaveAttribute(
            'data-plugin-names',
            'Reverb Hall|Delay Line|Grain Synth'
        );
    });

    it('should persist a toggled favorite under the sourdaw-favorites storage key', () => {
        render(<Sidebar />);

        fireEvent.click(screen.getByText('toggle favorite'));

        expect(window.localStorage.getItem('sourdaw-favorites')).toBe('["instrument-1"]');
    });

    it('should remove a favorite from the sourdaw-favorites storage key when toggled again', () => {
        render(<Sidebar />);

        fireEvent.click(screen.getByText('toggle favorite'));
        fireEvent.click(screen.getByText('toggle favorite'));

        expect(window.localStorage.getItem('sourdaw-favorites')).toBe('[]');
    });

    it('should import .opus and .wave files through the canonical audio-extension law', async () => {
        render(<Sidebar />);
        fireEvent.click(screen.getByText('Library'));
        fireEvent.click(screen.getByText('Imported'));
        await waitFor(() => expect(screen.getByTestId('samples-tab')).toHaveAttribute('data-status', 'ready'));

        const fileInput = document.querySelector('input[type="file"]');
        if (!fileInput) {
            throw new Error('Expected the Imported tab to render a file input');
        }

        // The picker hint is derived from the same extension law as the import
        // guard, so it must advertise the extensions the old hardcoded list missed.
        expect(fileInput).toHaveAttribute('accept', expect.stringContaining('.opus'));
        expect(fileInput).toHaveAttribute('accept', expect.stringContaining('.wave'));

        // Non-audio MIME types on purpose: acceptance must hinge on the file
        // extension alone, which is the branch the drifted inline list broke.
        const opus = new File([new Uint8Array([0])], 'beat.opus', { type: 'application/octet-stream' });
        const wave = new File([new Uint8Array([0])], 'loop.wave', { type: 'application/octet-stream' });
        const rejected = new File([new Uint8Array([0])], 'notes.txt', { type: 'text/plain' });

        await act(async () => {
            fireEvent.change(fileInput, { target: { files: [opus, wave, rejected] } });
        });

        expect(decodeAudioFileBuffer).toHaveBeenCalledTimes(2);
        expect(decodeAudioFileBuffer).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'beat.opus' }),
            expect.anything()
        );
        expect(decodeAudioFileBuffer).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'loop.wave' }),
            expect.anything()
        );
        expect(decodeAudioFileBuffer).not.toHaveBeenCalledWith(
            expect.objectContaining({ name: 'notes.txt' }),
            expect.anything()
        );
        await waitFor(() => expect(screen.getByText('2 samples')).toBeInTheDocument());
    });

    it('imports audio dropped on the Imported content and skips non-audio files', async () => {
        render(<Sidebar />);
        fireEvent.click(screen.getByText('Library'));
        fireEvent.click(screen.getByText('Imported'));
        await waitFor(() => expect(screen.getByTestId('samples-tab')).toHaveAttribute('data-status', 'ready'));
        const content = screen.getByTestId('browser-imported-content');
        const opus = importedOpusFile('dropped.opus');
        const rejected = new File([new Uint8Array([0])], 'notes.txt', { type: 'text/plain' });

        await act(async () => {
            expect(fireEvent.dragOver(content)).toBe(false);
            expect(fireEvent.drop(content, { dataTransfer: { files: [opus, rejected] } })).toBe(false);
        });

        expect(decodeAudioFileBuffer).toHaveBeenCalledTimes(1);
        expect(decodeAudioFileBuffer).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'dropped.opus' }),
            expect.anything()
        );
        expect(decodeAudioFileBuffer).not.toHaveBeenCalledWith(
            expect.objectContaining({ name: 'notes.txt' }),
            expect.anything()
        );
        await waitFor(() => expect(screen.getByText('1 sample')).toBeInTheDocument());
    });

    it('does not decode the files after the one in flight when the sidebar unmounts', async () => {
        let finishFast!: () => void;
        const fastDone = new Promise<void>((resolve) => {
            finishFast = resolve;
        });
        let unmountSidebar = (): void => {
            throw new Error('Expected render to assign unmountSidebar');
        };

        audioEngineMocks.decode.mockImplementation(async (file) => {
            if (file.name === 'fast.opus') {
                await fastDone;
                const decoded = await audioEngineMocks.decodeImportedFile(file);
                unmountSidebar();
                return decoded;
            }
            throw new Error('Expected the import loop to stop before decoding another file after unmount');
        });

        const { unmount } = render(<Sidebar />);
        unmountSidebar = unmount;

        const fileInput = await openImportedFileInput();
        const fast = importedOpusFile('fast.opus');
        const after = importedOpusFile('after.opus');

        await act(async () => {
            fireEvent.change(fileInput, { target: { files: [fast, after] } });
        });
        await waitFor(() => expect(decodeAudioFileBuffer).toHaveBeenCalledTimes(1));
        await act(async () => {
            finishFast();
            await Promise.resolve();
        });

        expect(decodeAudioFileBuffer).toHaveBeenCalledTimes(1);
        expect(decodeAudioFileBuffer).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'fast.opus' }),
            expect.anything()
        );
        expect(decodeAudioFileBuffer).not.toHaveBeenCalledWith(
            expect.objectContaining({ name: 'after.opus' }),
            expect.anything()
        );
        expect(vi.mocked(notifyUser)).not.toHaveBeenCalled();
    });

    it('stays silent when the sidebar unmounts while an import is decoding', async () => {
        let releaseInFlight!: () => void;
        const inFlightGate = new Promise<void>((resolve) => {
            releaseInFlight = resolve;
        });

        audioEngineMocks.decode.mockImplementation(async (file) => {
            if (file.name === 'pending.opus') {
                await inFlightGate;
            }
            return audioEngineMocks.decodeImportedFile(file);
        });

        const { unmount } = render(<Sidebar />);
        const fileInput = await openImportedFileInput();
        const pending = importedOpusFile('pending.opus');
        const after = importedOpusFile('after.opus');

        await act(async () => {
            fireEvent.change(fileInput, { target: { files: [pending, after] } });
        });
        await waitFor(() => expect(decodeAudioFileBuffer).toHaveBeenCalledTimes(1));
        unmount();
        await act(async () => {
            releaseInFlight();
            await Promise.resolve();
        });

        expect(decodeAudioFileBuffer).toHaveBeenCalledTimes(1);
        expect(decodeAudioFileBuffer).not.toHaveBeenCalledWith(
            expect.objectContaining({ name: 'after.opus' }),
            expect.anything()
        );
        expect(vi.mocked(notifyUser)).not.toHaveBeenCalled();
    });
});
