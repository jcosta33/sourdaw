import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { normalizeTrack } from '../../../models/Track';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { useTracks } from '../../hooks/useTracks';
import { TrackListHeader } from '../TrackListHeader';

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
    });

    afterEach(() => {
        timelineEditingStore.set(defaultTimelineEditingState);
    });

    it('offers the rarer track controls behind Track options', () => {
        renderHeader();

        openMenu('Track options');

        expect(screen.getByRole('menuitemcheckbox', { name: 'Show hidden tracks (0)' })).toBeInTheDocument();
        for (const name of [/^Track height:/, 'Auto-organize with AI', 'Add folder', 'Select master track']) {
            expect(screen.getByRole('menuitem', { name })).toBeInTheDocument();
        }
    });

    it('insets the plain options to the left edge of the check item', () => {
        renderHeader();

        openMenu('Track options');

        const items = [screen.getByRole('menuitemcheckbox'), ...screen.getAllByRole('menuitem')];
        expect(items).toHaveLength(5);
        for (const item of items) {
            expect(item).toHaveClass('pl-8');
        }
    });

    it('opens Track options on a right-click of the band', () => {
        renderHeader();

        fireEvent.contextMenu(screen.getByText('Tracks'));

        expect(screen.getByRole('menuitem', { name: 'Add folder' })).toBeInTheDocument();
    });

    it('cannot select a master track where there is none', () => {
        renderHeader();

        openMenu('Track options');

        expect(screen.getByRole('menuitem', { name: 'Select master track' })).toHaveAttribute('data-disabled');
    });

    it('names the hidden track count and shows the flag as checked', () => {
        showTracks(2);
        timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });
        renderHeader();

        openMenu('Track options');

        const toggle = screen.getByRole('menuitemcheckbox', { name: 'Show hidden tracks (2)' });
        expect(toggle).toHaveAttribute('aria-checked', 'true');
        expect(toggle).not.toHaveAttribute('data-disabled');
    });

    it('leaves the hidden tracks item unchecked while hidden tracks stay out', () => {
        showTracks(1);
        renderHeader();

        openMenu('Track options');

        expect(screen.getByRole('menuitemcheckbox', { name: 'Show hidden tracks (1)' })).toHaveAttribute(
            'aria-checked',
            'false'
        );
    });

    it('disables the hidden tracks item when no track is hidden', () => {
        renderHeader();

        openMenu('Track options');

        expect(screen.getByRole('menuitemcheckbox', { name: 'Show hidden tracks (0)' })).toHaveAttribute(
            'data-disabled'
        );
    });

    it('keeps the hidden tracks item usable while on after the last hidden track is shown again', () => {
        timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });
        renderHeader();

        openMenu('Track options');

        expect(screen.getByRole('menuitemcheckbox', { name: 'Show hidden tracks (0)' })).not.toHaveAttribute(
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
        expect(key.classList.contains('daw-lamp-line')).toBe(showing);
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

        openMenu('Track options');
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Show hidden tracks (1)' }));

        expect(timelineEditingStore.value?.showHiddenTracks).toBe(true);
    });

    it('adds an adjustment layer of the chosen type from the Add track menu', async () => {
        renderHeader();

        openMenu('Add track');
        fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Add adjustment layer' }), { key: 'ArrowRight' });
        const reverb = await screen.findByRole('menuitem', { name: 'Reverb' });
        for (const name of ['Eq', 'Compressor', 'Delay', 'Saturation', 'Filter', 'Stereo-width', 'Volume', 'Pan']) {
            expect(screen.getByRole('menuitem', { name })).toBeInTheDocument();
        }
        fireEvent.click(reverb);

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'createAdjustmentLayer',
            payload: expect.objectContaining({ name: 'Reverb Layer' }),
        });
    });

    it('adds a section from the Add track menu', () => {
        renderHeader();

        openMenu('Add track');
        fireEvent.click(screen.getByRole('menuitem', { name: 'Add section' }));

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
        fireEvent.click(screen.getByRole('menuitem', { name: 'Add chord' }));

        await vi.waitFor(() => expect(onAddChord).toHaveBeenCalledWith(addKey));
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});
