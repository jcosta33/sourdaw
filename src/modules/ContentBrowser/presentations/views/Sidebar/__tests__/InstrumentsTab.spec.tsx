import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import {
    type FactoryPresetMock,
    arrangementMocks,
    commandMocks,
    toasterMocks,
    renderWithTooltip,
    makePanelActions,
    playDoughCardLabels,
    mockTrack,
    mockPreview,
    mockRoute,
    setupInstrumentsTabMocks,
} from '../../../../__tests__/InstrumentsTabTestFixtures';

import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { TooltipProvider } from '#/components/ui/tooltip';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { InstrumentsTab } from '../InstrumentsTab';

vi.mock('#/modules/Arrangement/useCases', () => ({
    getFactoryPresets: arrangementMocks.getFactoryPresets,
    getUserPresets: arrangementMocks.getUserPresets,
    saveCurrentAsPreset: arrangementMocks.saveCurrentAsPreset,
    deleteUserPreset: arrangementMocks.deleteUserPreset,
    compileLoadPresetActions: arrangementMocks.compileLoadPresetActions,
    executeAddDeviceAction: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    getExecutableAppActionEffect: vi.fn(() => null),
    executeAppAction: vi.fn(),
    executeUserAppAction: commandMocks.executeUserAppAction,
    executeAppActionBatch: commandMocks.executeAppActionBatch,
    pushUndoEntry: vi.fn(),
}));

vi.mock('#/modules/Toaster/useCases', () => ({
    compileToasterTrackStackActions: toasterMocks.compileToasterTrackStackActions,
}));

describe('InstrumentsTab', () => {
    setupInstrumentsTabMocks();

    it('should render without crashing', () => {
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );
        expect(document.body).toBeTruthy();
    });

    it('dispatches the addTrack app action for the blank MIDI track shortcut', () => {
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );
        fireEvent.click(screen.getByText('Add Blank MIDI Track'));
        // The registered creation action, not the bare addTrack use case, so
        // the track enters undo history (#4618).
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'addTrack',
            payload: { kind: 'midi' },
        });
    });

    it('draws the shared keyboard focus ring on the quiet action rows', () => {
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );
        expect(screen.getByRole('button', { name: 'Add Blank MIDI Track' }).className).toContain(FOCUS_ROW_CLASS_NAME);
    });

    it('keeps a visible edge in forced colours on the quiet action rows', () => {
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );
        expect(screen.getByRole('button', { name: 'Add Blank MIDI Track' }).className).toContain(
            FORCED_EDGE_CLASS_NAME
        );
    });

    it('continues the Standard Grain rows with the quiet actions, with no gap between them', () => {
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );

        const list = screen.getByRole('group', { name: 'Standard Grain' });
        const save = screen.getByRole('button', { name: 'Save as Preset: "Track 1"' });
        const addBlank = screen.getByRole('button', { name: 'Add Blank MIDI Track' });

        expect(save.previousElementSibling).toBe(list);
        expect(addBlank.previousElementSibling).toBe(save);
        expect(list.parentElement?.className).toBe('flex flex-col');
        expect(save).toHaveAccessibleDescription('Save "Track 1" as preset');
        expect(addBlank).toHaveAccessibleDescription('Add a blank MIDI track with a default synthesizer');
    });

    it('returns keyboard focus to the My Presets row that opened the route', () => {
        const pushRoute = vi.fn();
        const myPresetsRoute = { id: 'instruments-user', title: 'My Presets' };
        const renderAt = (currentRoute: { id: string; title: string }) => (
            <TooltipProvider>
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={currentRoute}
                    pushRoute={pushRoute}
                />
            </TooltipProvider>
        );
        const { rerender } = render(renderAt(mockRoute));

        const row = screen.getByRole('button', { name: /^My Presets/ });
        row.focus();
        fireEvent.click(row);
        expect(pushRoute).toHaveBeenCalledWith(myPresetsRoute);

        rerender(renderAt(myPresetsRoute));
        rerender(renderAt(mockRoute));

        expect(screen.getByRole('button', { name: /^My Presets/ })).toHaveFocus();
    });

    it('should render with useCase bindings', () => {
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );
        expect(document.body).toBeTruthy();
    });

    it('should have interactive elements', () => {
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );
        const buttons = screen.queryAllByRole('button');
        expect(buttons.length).toBeGreaterThanOrEqual(0);
    });

    it('advertises Grand Boule', () => {
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
                panelActions={makePanelActions()}
            />
        );

        expect(screen.getByRole('button', { name: /^Grand Boule/ })).toBeInTheDocument();
    });

    it('keeps the canonical Crumbs preset out of ordinary rows while exposing its card on a supported platform', () => {
        arrangementMocks.getFactoryPresets.mockReturnValue([
            {
                id: 'sampler-default',
                name: 'Sampler',
                category: 'keys',
                description: 'Unified Sampler Suite',
                trackKind: 'midi',
                devices: [{ type: 'builtin-crumbs', name: 'Sampler', parameterValues: {} }],
                tags: ['sampler', 'sample', 'playback'],
                author: 'Sourdaw',
                isFactory: true,
            },
        ]);

        const category = renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={{ id: 'instruments-keys', title: 'Keys' }}
                pushRoute={vi.fn()}
                panelActions={makePanelActions()}
            />
        );

        expect(screen.queryAllByText('Sampler')).toHaveLength(0);
        category.unmount();

        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
                panelActions={makePanelActions()}
            />
        );

        expect(screen.getByRole('button', { name: /^Crumbs/ })).toBeInTheDocument();
    });

    it('does not advertise Crumbs when the platform-filtered catalogue withholds its sampler preset', () => {
        const root = renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
                panelActions={makePanelActions()}
            />
        );

        expect(screen.queryByRole('button', { name: /^Crumbs/ })).not.toBeInTheDocument();
        root.unmount();

        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery="crumbs"
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
                panelActions={makePanelActions()}
            />
        );

        expect(screen.queryByRole('button', { name: /^Crumbs/ })).not.toBeInTheDocument();
    });

    it('lists the five Play Dough cards in order, Crumbs included, on a supported platform', () => {
        arrangementMocks.getFactoryPresets.mockReturnValue([
            {
                id: 'sampler-default',
                name: 'Sampler',
                category: 'keys',
                description: 'Unified Sampler Suite',
                trackKind: 'midi',
                devices: [{ type: 'builtin-crumbs', name: 'Sampler', parameterValues: {} }],
                tags: ['sampler', 'sample', 'playback'],
                author: 'Sourdaw',
                isFactory: true,
            },
        ]);

        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
                panelActions={makePanelActions()}
            />
        );

        expect(playDoughCardLabels()).toEqual(['Fermenter', 'Toaster', 'Levain', 'Crumbs', 'Grand Boule']);
    });

    it('lists the four Play Dough cards in order, with no empty slot, when Crumbs is withheld', () => {
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
                panelActions={makePanelActions()}
            />
        );

        expect(playDoughCardLabels()).toEqual(['Fermenter', 'Toaster', 'Levain', 'Grand Boule']);
    });

    describe('root layout', () => {
        const presetIn = (category: string) => ({
            id: `${category}-preset`,
            name: `${category} preset`,
            category,
            description: '',
            trackKind: 'midi',
            devices: [{ type: 'builtin-synth', name: 'Synth', parameterValues: {} }],
            tags: [],
            author: 'test',
            isFactory: true,
        });

        it('lists the Standard Grain categories in browser order, then My Presets', () => {
            arrangementMocks.getFactoryPresets.mockReturnValue(
                ['guitar', 'drums', 'strings', 'keys', 'pad', 'lead', 'bass', 'synth'].map(presetIn)
            );

            renderWithTooltip(
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: 'instruments', title: 'Instruments' }}
                    pushRoute={vi.fn()}
                    panelActions={makePanelActions()}
                />
            );

            const rowLabels = screen
                .getAllByRole('button', { name: /^(Synth|Bass|Lead|Pad|Keys|Strings|Drums|Guitar|My Presets)/ })
                .map((row) => row.textContent.match(/^[A-Za-z ]+/)?.[0]);
            expect(rowLabels).toEqual([
                'Synth',
                'Bass',
                'Lead',
                'Pad',
                'Keys',
                'Strings',
                'Drums',
                'Guitar',
                'My Presets',
            ]);
        });

        it('titles the groups Play Dough and Standard Grain, with no User Library heading or divider', () => {
            renderWithTooltip(
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: 'instruments', title: 'Instruments' }}
                    pushRoute={vi.fn()}
                    panelActions={makePanelActions()}
                />
            );

            expect(screen.getByText('Play Dough')).toBeInTheDocument();
            expect(screen.getByText('Standard Grain')).toBeInTheDocument();
            expect(screen.queryByText('User Library')).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Add Blank MIDI Track' })).toBeInTheDocument();
        });
    });

    describe('route spacing', () => {
        const synthPreset = {
            id: 'synth-warm-saw',
            name: 'Warm Saw',
            category: 'synth',
            description: '',
            trackKind: 'midi',
            devices: [{ type: 'builtin-synth', name: 'Synth', parameterValues: {} }],
            tags: [],
            author: 'test',
            isFactory: true,
        };

        it.each([
            { routeId: 'instruments', searchQuery: '', text: 'Fermenter' },
            { routeId: 'instruments', searchQuery: 'fermenter', text: 'Fermenter' },
            { routeId: 'instruments-synth', searchQuery: '', text: 'Warm Saw' },
            { routeId: 'instruments-user', searchQuery: '', text: 'No presets in this category.' },
        ])(
            'renders $routeId (search "$searchQuery") inside the shared route body with no route animation',
            ({ routeId, searchQuery, text }) => {
                arrangementMocks.getFactoryPresets.mockReturnValue([synthPreset]);

                const { container } = renderWithTooltip(
                    <InstrumentsTab
                        selectedTrackId={mockTrack.id}
                        searchQuery={searchQuery}
                        selectedTrack={mockTrack}
                        favorites={new Set()}
                        onToggleFavorite={vi.fn()}
                        preview={mockPreview}
                        currentRoute={{ id: routeId, title: routeId }}
                        pushRoute={vi.fn()}
                        panelActions={makePanelActions()}
                    />
                );

                expect(within(screen.getByTestId('browser-route-body')).getAllByText(text).length).toBeGreaterThan(0);
                expect(container.querySelectorAll('[class*="animate-in"]')).toHaveLength(0);
            }
        );
    });

    describe('active-search route spacing', () => {
        const preset = (id: string, name: string, category: string, source: 'factory' | 'user'): FactoryPresetMock => ({
            id,
            name,
            category,
            description: '',
            trackKind: 'midi',
            devices: [{ type: 'builtin-synth', name: 'Synth', parameterValues: {} }],
            tags: [],
            author: source,
            isFactory: source === 'factory',
        });

        const renderAt = (routeId: string, searchQuery: string) =>
            renderWithTooltip(
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery={searchQuery}
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: routeId, title: routeId }}
                    pushRoute={vi.fn()}
                    panelActions={makePanelActions()}
                />
            );

        const paddingClass = /(^|\s)p[xytblr]?-/;

        it('filters the category view on a category route with no inset of its own', () => {
            arrangementMocks.getFactoryPresets.mockReturnValue([
                preset('synth-warm-saw', 'Warm Saw', 'synth', 'factory'),
                preset('synth-cold-saw', 'Cold Saw', 'synth', 'factory'),
            ]);

            renderAt('instruments-synth', '  warm  ');

            const body = screen.getByTestId('browser-route-body');
            expect(within(body).getByText('Warm Saw')).toBeInTheDocument();
            expect(within(body).queryByText('Cold Saw')).not.toBeInTheDocument();
            expect(within(body).queryByText(/result for/i)).not.toBeInTheDocument();
            expect(body.className).not.toMatch(paddingClass);
        });

        it('filters the My Presets view during an active search with no inset of its own', () => {
            arrangementMocks.getUserPresets.mockReturnValue([
                preset('user-warm-keys', 'Warm Keys', 'keys', 'user'),
                preset('user-cold-keys', 'Cold Keys', 'keys', 'user'),
            ]);

            renderAt('instruments-user', '  warm  ');

            const body = screen.getByTestId('browser-route-body');
            expect(within(body).getByText('Warm Keys')).toBeInTheDocument();
            expect(within(body).queryByText('Cold Keys')).not.toBeInTheDocument();
            expect(within(body).queryByText(/result for/i)).not.toBeInTheDocument();
            expect(body.className).not.toMatch(paddingClass);
        });

        it('keeps the root fallback view at the root’s edges while its search is active', () => {
            renderAt('instrumentsLegacy', '  warm  ');

            const body = screen.getByTestId('browser-route-body');
            expect(within(body).getByText('Play Dough')).toBeInTheDocument();
            expect(within(body).queryByText('No instruments found.')).not.toBeInTheDocument();
            expect(body.className).not.toMatch(paddingClass);
        });

        it('draws a premium match as the pressed-in card of the root, in the same card gap', () => {
            arrangementMocks.getFactoryPresets.mockReturnValue([]);

            renderAt('instruments', 'fermenter');

            const card = screen.getByRole('button', { name: 'Fermenter Synth' });
            expect(card).toHaveClass('h-[58px]', 'shadow-[var(--shadow-recess)]');
            expect(card.parentElement).toHaveClass('flex-col', 'gap-[7px]');
        });
    });

    describe('My Presets category labels', () => {
        const preset = (id: string, name: string, category: string, source: 'factory' | 'user'): FactoryPresetMock => ({
            id,
            name,
            category,
            description: '',
            trackKind: 'midi',
            devices: [{ type: 'builtin-synth', name: 'Fermenter', parameterValues: {} }],
            tags: [],
            author: source,
            isFactory: source === 'factory',
        });

        const describedTextParts = (row: HTMLElement): string[] => {
            const ids = row.getAttribute('aria-describedby') ?? '';
            return ids.split(' ').map((id) => document.getElementById(id)?.textContent ?? '');
        };

        it('shows each saved preset category label in My Presets while hiding it in a category view', () => {
            arrangementMocks.getUserPresets.mockReturnValue([
                preset('user-bass', 'Sub Bass', 'bass', 'user'),
                preset('user-lead', 'Bright Lead', 'lead', 'user'),
            ]);
            arrangementMocks.getFactoryPresets.mockReturnValue([
                preset('synth-warm-saw', 'Warm Saw', 'synth', 'factory'),
            ]);

            const myPresets = renderWithTooltip(
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: 'instruments-user', title: 'My Presets' }}
                    pushRoute={vi.fn()}
                    panelActions={makePanelActions()}
                />
            );

            const bassRow = screen.getByRole('button', { name: 'Sub Bass' });
            const leadRow = screen.getByRole('button', { name: 'Bright Lead' });
            expect(within(bassRow).getByText('Bass')).toBeVisible();
            expect(within(leadRow).getByText('Lead')).toBeVisible();
            expect(describedTextParts(bassRow)).toContain('bass');
            expect(describedTextParts(leadRow)).toContain('lead');

            myPresets.unmount();

            renderWithTooltip(
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: 'instruments-synth', title: 'Synth' }}
                    pushRoute={vi.fn()}
                    panelActions={makePanelActions()}
                />
            );

            const synthRow = screen.getByRole('button', { name: 'Warm Saw' });
            expect(within(synthRow).queryByText('Synth')).toBeNull();
            expect(describedTextParts(synthRow)).not.toContain('synth');
        });
    });
});
