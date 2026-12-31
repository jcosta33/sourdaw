import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { injectPromptDraft, submitAdmittedPromptRequest } from '#/modules/AiRuntime/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { playheadPositionRef } from '#/modules/Transport/stores';

import { normalizeTrack } from '../../../models/Track';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { selectTrack } from '../../../useCases/toggleTrackState/selectTrack';
import { useTracks } from '../../hooks/useTracks';
import { TrackListHeader } from '../TrackListHeader';

vi.mock('#/modules/AiRuntime/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AiRuntime/useCases')>()),
    injectPromptDraft: vi.fn(),
    submitAdmittedPromptRequest: vi.fn(),
}));

vi.mock('../../../useCases/toggleTrackState/selectTrack', () => ({
    selectTrack: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

vi.mock('../../hooks/useTracks', () => ({
    useTracks: vi.fn(() => ({ tracks: [], selectedTrackId: null })),
}));

vi.mock('../../../useCases/getTrackTemplates', () => ({
    getTrackTemplates: vi.fn(() => []),
}));

// The suite stubs tooltips out; the keys' own are asserted here.
vi.unmock('#/components/ui/tooltip');

const track = (id: string, hidden: boolean) => normalizeTrack({ id, name: id, kind: 'audio', hidden });

const renderHeader = (onAddChord?: (opener: HTMLElement | null) => void) =>
    render(
        <TooltipProvider>
            <TrackListHeader height={43} onAddChord={onAddChord} />
        </TooltipProvider>
    );

const band = (): Element => {
    const element = screen.getByRole('button', { name: 'Add track' }).closest('.group\\/band');
    if (!element) {
        throw new Error('expected the band');
    }
    return element;
};

// Radix DropdownMenu triggers open on pointerdown.
const openMenu = (name: string): void => {
    fireEvent.pointerDown(screen.getByRole('button', { name }), { pointerId: 1, button: 0 });
};

const showTracks = (hiddenCount: number): void => {
    vi.mocked(useTracks).mockReturnValue({
        tracks: Array.from({ length: hiddenCount }, (_, index) => track(`hidden-${index}`, true)),
        selectedTrackId: null,
    });
};

describe('TrackListHeader', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        showTracks(0);
        timelineEditingStore.set(defaultTimelineEditingState);
        playheadPositionRef.current = 0;
    });

    afterEach(() => {
        timelineEditingStore.set(defaultTimelineEditingState);
    });

    it('offers the rarer track controls behind Track options', () => {
        renderHeader();

        openMenu('Track options');

        expect(screen.getByRole('menuitemcheckbox', { name: 'Show Hidden Tracks (0)' })).toBeInTheDocument();
        for (const name of [/^Track Height:/, 'Auto-Organize with AI…', 'Add Folder', 'Select Master Track']) {
            expect(screen.getByRole('menuitem', { name })).toBeInTheDocument();
        }
    });

    it('starts the plain option labels at the same x as the check item label', () => {
        renderHeader();

        openMenu('Track options');

        const items = [screen.getByRole('menuitemcheckbox'), ...screen.getAllByRole('menuitem')];
        expect(items).toHaveLength(5);
        for (const item of items) {
            expect(item).toHaveClass('pl-[26px]');
        }
    });

    it('opens Track options on a right-click of the band', () => {
        renderHeader();

        fireEvent.contextMenu(screen.getByText('Tracks'));

        expect(screen.getByRole('menuitem', { name: 'Add Folder' })).toBeInTheDocument();
    });

    it('cannot select a master track where there is none', () => {
        renderHeader();

        openMenu('Track options');

        expect(screen.getByRole('menuitem', { name: 'Select Master Track' })).toHaveAttribute('data-disabled');
    });

    it('names the hidden track count and shows the flag as checked', () => {
        showTracks(2);
        timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });
        renderHeader();

        openMenu('Track options');

        const toggle = screen.getByRole('menuitemcheckbox', { name: 'Show Hidden Tracks (2)' });
        expect(toggle).toHaveAttribute('aria-checked', 'true');
        expect(toggle).not.toHaveAttribute('data-disabled');
    });

    it('leaves the hidden tracks item unchecked while hidden tracks stay out', () => {
        showTracks(1);
        renderHeader();

        openMenu('Track options, 1 hidden track');

        expect(screen.getByRole('menuitemcheckbox', { name: 'Show Hidden Tracks (1)' })).toHaveAttribute(
            'aria-checked',
            'false'
        );
    });

    it('disables the hidden tracks item when no track is hidden', () => {
        renderHeader();

        openMenu('Track options');

        expect(screen.getByRole('menuitemcheckbox', { name: 'Show Hidden Tracks (0)' })).toHaveAttribute(
            'data-disabled'
        );
    });

    it('counts no hidden VCA track, which has no row to bring back', () => {
        vi.mocked(useTracks).mockReturnValue({
            tracks: [normalizeTrack({ id: 'vca-1', name: 'VCA 1', kind: 'vca', hidden: true })],
            selectedTrackId: null,
        });
        renderHeader();

        // At rest and out of sight: a hidden row track would name the count and keep the key in view.
        expect(screen.getByRole('button', { name: 'Track options' })).toHaveClass('opacity-0');
        openMenu('Track options');

        expect(screen.getByRole('menuitemcheckbox', { name: 'Show Hidden Tracks (0)' })).toHaveAttribute(
            'data-disabled'
        );
    });

    it('keeps the hidden tracks item usable while on after the last hidden track is shown again', () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });
        renderHeader();

        openMenu('Track options');

        expect(screen.getByRole('menuitemcheckbox', { name: 'Show Hidden Tracks (0)' })).not.toHaveAttribute(
            'data-disabled'
        );
    });

    it('says on the key that hidden tracks are showing', async () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });
        renderHeader();

        fireEvent.focus(screen.getByRole('button', { name: 'Track options' }));

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Track options: showing hidden tracks');
    });

    it.each([true, false])('draws the Track options key as on only while hidden tracks show: %s', (showing) => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: showing });
        renderHeader();
        const key = screen.getByRole('button', { name: 'Track options' });

        // An unprefixed daw-key-on would lose to the key's own daw-key, later in the compiled order.
        expect(key).toHaveClass('daw-key', 'data-[hidden-tracks=shown]:daw-key-on');
        expect(key.getAttribute('data-hidden-tracks')).toBe(showing ? 'shown' : null);
        expect(key).not.toHaveAttribute('aria-pressed');
        expect(key).not.toHaveClass('daw-lamp-line');
        expect(key.classList.contains('daw-lamp-icon')).toBe(showing);
    });

    it.each(['Track options', 'Inline automation', 'Add track'])(
        'gives the %s key a tooltip and no browser title',
        async (name) => {
            renderHeader();
            const key = screen.getByRole('button', { name });

            fireEvent.focus(key);

            const expected = name === 'Add track' ? 'Add Track' : name;
            expect(await screen.findByRole('tooltip')).toHaveTextContent(expected);
            expect(key).not.toHaveAttribute('title');
        }
    );

    it('turns hidden tracks on from the menu', () => {
        showTracks(1);
        renderHeader();

        openMenu('Track options, 1 hidden track');
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Show Hidden Tracks (1)' }));

        expect(timelineEditingStore.value?.showHiddenTracks).toBe(true);
    });

    it('adds an adjustment layer of the chosen type from the Add track menu', async () => {
        renderHeader();

        openMenu('Add track');
        fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Add Adjustment Layer' }), { key: 'ArrowRight' });
        const reverb = await screen.findByRole('menuitem', { name: 'Reverb' });
        for (const name of ['EQ', 'Compressor', 'Delay', 'Saturation', 'Filter', 'Stereo Width', 'Volume', 'Pan']) {
            expect(screen.getByRole('menuitem', { name })).toBeInTheDocument();
        }
        const typeMenu = reverb.closest('[role="menu"]');
        if (!(typeMenu instanceof HTMLElement)) {
            throw new TypeError('the effect types stand in no menu');
        }
        expect(within(typeMenu).getAllByRole('menuitem')).toHaveLength(9);
        fireEvent.click(reverb);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'createAdjustmentLayer',
            payload: { name: 'Reverb Layer', effectType: 'reverb' },
        });
    });

    /** Opens the adjustment layer types from the keyboard and waits for the focus to move into them. */
    const openTypeMenu = async (): Promise<HTMLElement> => {
        openMenu('Add track');
        const opener = screen.getByRole('menuitem', { name: 'Add Adjustment Layer' });
        act(() => opener.focus());
        fireEvent.keyDown(opener, { key: 'ArrowRight' });
        const first = await screen.findByRole('menuitem', { name: 'EQ' });
        const typeMenu = first.closest('[role="menu"]');
        if (!(typeMenu instanceof HTMLElement)) {
            throw new TypeError('the effect types stand in no menu');
        }
        await vi.waitFor(() => expect(typeMenu.contains(document.activeElement)).toBe(true));
        return typeMenu;
    };

    it('opens the adjustment layer types outside the header and gives the Add track key the focus back after a choice', async () => {
        const { container } = renderHeader();
        const addKey = screen.getByRole('button', { name: 'Add track' });

        const typeMenu = await openTypeMenu();

        expect(container).toContainElement(addKey);
        expect(container).not.toContainElement(typeMenu);
        fireEvent.click(within(typeMenu).getByRole('menuitem', { name: 'Pan' }));
        await vi.waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
        await vi.waitFor(() => expect(addKey).toHaveFocus());
    });

    it('wraps the arrow keys between the first and last adjustment layer types', async () => {
        renderHeader();
        const typeMenu = await openTypeMenu();
        const first = within(typeMenu).getByRole('menuitem', { name: 'EQ' });
        const last = within(typeMenu).getByRole('menuitem', { name: 'Pan' });
        await vi.waitFor(() => expect(first).toHaveFocus());

        fireEvent.keyDown(first, { key: 'ArrowUp' });
        await vi.waitFor(() => expect(last).toHaveFocus());

        fireEvent.keyDown(last, { key: 'ArrowDown' });
        await vi.waitFor(() => expect(first).toHaveFocus());
    });

    it('gives the Add track key the focus back after Escape in the adjustment layer types', async () => {
        renderHeader();
        const addKey = screen.getByRole('button', { name: 'Add track' });
        const typeMenu = await openTypeMenu();

        fireEvent.keyDown(within(typeMenu).getByRole('menuitem', { name: 'EQ' }), { key: 'Escape' });

        await vi.waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
        await vi.waitFor(() => expect(addKey).toHaveFocus());
    });

    it('closes the Add track menu on an outside press and on a second press of its key', async () => {
        render(
            <TooltipProvider>
                <button type="button">Outside</button>
                <TrackListHeader height={43} />
            </TooltipProvider>
        );
        const outside = screen.getByRole('button', { name: 'Outside' });
        const addKey = screen.getByRole('button', { name: 'Add track' });
        // The menu starts to listen for outside presses a task after it opens.
        const settle = (): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve)));

        openMenu('Add track');
        await settle();
        fireEvent.pointerDown(outside, { pointerId: 1, button: 0 });
        fireEvent.click(outside);
        await vi.waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

        openMenu('Add track');
        await settle();
        expect(screen.getByRole('menu')).toBeInTheDocument();
        fireEvent.pointerDown(addKey, { pointerId: 1, button: 0 });
        fireEvent.click(addKey);
        await vi.waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
        await vi.waitFor(() => expect(addKey).toHaveFocus());
    });

    it('adds a section from the Add track menu', () => {
        renderHeader();

        openMenu('Add track');
        fireEvent.click(screen.getByRole('menuitem', { name: 'Add Section' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'addSection',
            payload: expect.objectContaining({ name: 'New Section', startBeat: 0, endBeat: 16 }),
        });
    });

    it('asks for a chord once the Add track menu has closed, naming the key as the opener', async () => {
        const onAddChord = vi.fn();
        renderHeader(onAddChord);
        const addKey = screen.getByRole('button', { name: 'Add track' });

        openMenu('Add track');
        fireEvent.click(screen.getByRole('menuitem', { name: 'Add Chord…' }));

        await vi.waitFor(() => expect(onAddChord).toHaveBeenCalledWith(addKey));
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('asks for a chord only when the menu is gone', async () => {
        let menuWhenAsked: HTMLElement | null | undefined;
        renderHeader(() => {
            menuWhenAsked = screen.queryByRole('menu');
        });

        openMenu('Add track');
        fireEvent.click(screen.getByRole('menuitem', { name: 'Add Chord…' }));

        await vi.waitFor(() => expect(menuWhenAsked).toBeNull());
    });

    it('leaves the focus in the AI composer once Auto-organize has closed the menu', async () => {
        vi.mocked(injectPromptDraft).mockImplementation(() => {
            screen.getByRole('textbox', { name: 'AI composer', hidden: true }).focus();
        });
        render(
            <TooltipProvider>
                <textarea aria-label="AI composer" />
                <TrackListHeader height={43} />
            </TooltipProvider>
        );

        openMenu('Track options');
        fireEvent.click(screen.getByRole('menuitem', { name: 'Auto-Organize with AI…' }));

        await vi.waitFor(() => expect(injectPromptDraft).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
        // Past the closing menu's own focus move, which runs on a timer.
        await act(() => new Promise((resolve) => setTimeout(resolve)));
        expect(screen.getByRole('textbox', { name: 'AI composer' })).toHaveFocus();
        // The draft waits in the composer: nothing is sent or run.
        expect(submitAdmittedPromptRequest).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('returns the focus to the options key when the composer refuses the Auto-organize draft', async () => {
        // A busy composer takes no draft, so nothing moves the focus.
        vi.mocked(injectPromptDraft).mockImplementation(() => {});
        renderHeader();
        const options = screen.getByRole('button', { name: 'Track options' });

        openMenu('Track options');
        fireEvent.click(screen.getByRole('menuitem', { name: 'Auto-Organize with AI…' }));

        await vi.waitFor(() => expect(injectPromptDraft).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(options).toHaveFocus());
    });

    it('opens nothing more on a right-click inside the Add track menu', () => {
        renderHeader();
        openMenu('Add track');

        fireEvent.contextMenu(screen.getByRole('menuitem', { name: 'Add Section' }));

        expect(screen.queryByRole('menuitem', { name: 'Add Folder' })).not.toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Add Section' })).toBeInTheDocument();
    });

    it('opens nothing on a right-click inside a key tooltip', async () => {
        renderHeader();
        fireEvent.focus(screen.getByRole('button', { name: 'Inline automation' }));

        fireEvent.contextMenu(await screen.findByRole('tooltip'));

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it.each([
        { hidden: 1, name: 'Track options, 1 hidden track' },
        { hidden: 3, name: 'Track options, 3 hidden tracks' },
    ])('keeps the key in sight and names the count with $hidden hidden', async ({ hidden, name }) => {
        showTracks(hidden);
        renderHeader();
        const key = screen.getByRole('button', { name });

        expect(key).toHaveClass('opacity-100');
        expect(key).not.toHaveClass('opacity-0');
        fireEvent.focus(key);
        expect(await screen.findByRole('tooltip')).toHaveTextContent(name);
    });

    it('rests the key out of sight while no track is hidden', () => {
        renderHeader();

        expect(screen.getByRole('button', { name: 'Track options' })).toHaveClass('opacity-0');
    });

    it('shows a failed master freeze, says why and selects the master on a press', async () => {
        const master = normalizeTrack({
            id: 'master-1',
            name: 'Master',
            kind: 'master',
            freezeState: { status: 'error', errorMessage: 'Disk full' },
        });
        vi.mocked(useTracks).mockReturnValue({ tracks: [master], selectedTrackId: null });
        renderHeader();
        const alert = screen.getByRole('button', { name: 'Master track freeze failed' });

        fireEvent.focus(alert);
        expect(await screen.findByRole('tooltip')).toHaveTextContent('Disk full');
        fireEvent.click(alert);

        expect(selectTrack).toHaveBeenCalledExactlyOnceWith('master-1');
    });

    it('queries the band for its width, and gives way in the title before the keys', () => {
        renderHeader();
        const title = screen.getByText('Tracks');
        const options = screen.getByRole('button', { name: 'Track options' });

        expect(title.closest('.group\\/band')).toHaveClass('@container/track-band');
        expect(title).toHaveClass('truncate', '@max-[188px]/track-band:min-w-[34px]');
        expect(options).toHaveClass('@max-[188px]/track-band:absolute', '@max-[188px]/track-band:left-1');
        for (const name of ['Track options', 'Inline automation', 'Add track']) {
            expect(screen.getByRole('button', { name })).toHaveClass('@max-[156px]/track-band:w-6');
        }
    });

    it("pads the band's keys 9px in from the column, as the rows are", () => {
        renderHeader();

        const keys = screen.getByRole('button', { name: 'Add track' }).closest('.pl-3');

        expect(keys).toHaveClass('pr-[9px]', '@max-[188px]/track-band:pr-[5px]');
    });

    describe('the title under the options key in a narrow column', () => {
        const HIDDEN_TITLE = '@max-[188px]/track-band:opacity-0';
        const title = () => screen.getByText('Tracks');
        const options = () => screen.getByRole('button', { name: /^Track options/ });
        const originalMatchMedia = window.matchMedia;

        /** A screen with nothing to hover with. */
        const withoutHover = (query: string): MediaQueryList => ({
            matches: query === '(hover: none)',
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
        });

        afterEach(() => {
            window.matchMedia = originalMatchMedia;
        });

        it.each([
            { trigger: 'the pointer over the band', reveal: () => fireEvent.pointerEnter(band()) },
            {
                trigger: 'the keyboard’s focus on a key',
                reveal: () => act(() => screen.getByRole('button', { name: 'Add track' }).focus()),
            },
        ])('gives way with $trigger, which shows the key at rest', ({ reveal }) => {
            renderHeader();
            expect(options()).toHaveClass('opacity-0');
            expect(title()).not.toHaveClass(HIDDEN_TITLE);

            reveal();

            expect(options()).toHaveClass('opacity-100');
            expect(title()).toHaveClass(HIDDEN_TITLE);
        });

        it('gives way where there is no hover, where the key always shows', () => {
            window.matchMedia = withoutHover;
            renderHeader();

            expect(options()).toHaveClass('opacity-100');
            expect(title()).toHaveClass(HIDDEN_TITLE);
        });

        it.each([
            { state: 'a track hidden', arrange: () => showTracks(1) },
            {
                state: 'hidden tracks shown',
                arrange: () => timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true }),
            },
        ])('is not drawn with $state, while the key stays in sight', ({ arrange }) => {
            arrange();
            renderHeader();

            expect(options()).toHaveClass('opacity-100');
            expect(title()).toHaveClass(HIDDEN_TITLE);
        });

        it('is not drawn while the options menu is open, and comes back when it closes', async () => {
            renderHeader();
            const key = options();

            openMenu('Track options');
            expect(key).toHaveClass('opacity-100');
            expect(title()).toHaveClass(HIDDEN_TITLE);

            fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
            // Escape hands the keyboard's focus back to the key, which holds it in sight until it leaves.
            await vi.waitFor(() => expect(key).toHaveFocus());
            act(() => key.blur());
            expect(title()).not.toHaveClass(HIDDEN_TITLE);
        });
    });

    describe('the options key after the focus reaches the master', () => {
        const options = () => screen.getByRole('button', { name: 'Track options' });
        const renderWithMaster = (): HTMLElement => {
            const master = normalizeTrack({ id: 'master-1', name: 'Master', kind: 'master' });
            vi.mocked(useTracks).mockReturnValue({ tracks: [master], selectedTrackId: null });
            renderHeader();
            return screen.getByRole('button', { name: 'Master' });
        };

        it('goes when the pointer leaves after a mouse press', () => {
            const master = renderWithMaster();
            // jsdom calls every focus visible; a browser does not call the one a press leaves so.
            const matches = master.matches.bind(master);
            vi.spyOn(master, 'matches').mockImplementation(
                (selector) => selector !== ':focus-visible' && matches(selector)
            );

            fireEvent.pointerEnter(band());
            act(() => master.focus());
            fireEvent.click(master);
            expect(options()).toHaveClass('opacity-100');
            fireEvent.pointerLeave(band());

            expect(master).toHaveFocus();
            expect(options()).toHaveClass('opacity-0');
        });

        it('stays out of sight when Space is pressed on the focus a press left on the master', () => {
            const master = renderWithMaster();
            const matches = master.matches.bind(master);
            vi.spyOn(master, 'matches').mockImplementation(
                (selector) => selector !== ':focus-visible' && matches(selector)
            );
            fireEvent.pointerEnter(band());
            act(() => master.focus());
            fireEvent.pointerLeave(band());

            fireEvent.keyDown(master, { key: ' ' });

            expect(master).toHaveFocus();
            expect(options()).toHaveClass('opacity-0');
        });

        it('stays while it has the focus itself, visible or not, until that focus leaves', () => {
            renderWithMaster();
            const key = options();
            const matches = key.matches.bind(key);
            vi.spyOn(key, 'matches').mockImplementation(
                (selector) => selector !== ':focus-visible' && matches(selector)
            );

            act(() => key.focus());
            fireEvent.pointerEnter(band());
            fireEvent.pointerLeave(band());
            expect(key).toHaveClass('opacity-100');

            act(() => key.blur());
            expect(key).toHaveClass('opacity-0');
        });

        it('stays while the focus came by the keyboard, and goes when that focus leaves', () => {
            const master = renderWithMaster();

            act(() => master.focus());
            fireEvent.pointerEnter(band());
            fireEvent.pointerLeave(band());
            expect(options()).toHaveClass('opacity-100');

            act(() => master.blur());
            expect(options()).toHaveClass('opacity-0');
        });
    });

    it('adds a section where the playhead stands', () => {
        playheadPositionRef.current = 32;
        renderHeader();

        openMenu('Add track');
        fireEvent.click(screen.getByRole('menuitem', { name: 'Add Section' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'addSection',
            payload: expect.objectContaining({ startBeat: 32, endBeat: 48 }),
        });
    });
});
