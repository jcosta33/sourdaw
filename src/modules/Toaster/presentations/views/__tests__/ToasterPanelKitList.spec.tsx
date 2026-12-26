import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    toasterStore,
    updateKit,
} from '../../../stores/toasterStore';
import { getToasterPresetSummaries } from '../../../useCases/getToasterPresetSummaries';
import { ToasterPanel } from '../ToasterPanel';

const mocks = vi.hoisted(() => ({ selectToasterFactoryKit: vi.fn(), startSequencer: vi.fn() }));

vi.mock('../../../useCases/selectToasterFactoryKit', () => ({
    selectToasterFactoryKit: mocks.selectToasterFactoryKit,
}));
vi.mock('../../../useCases/startSequencer', () => ({ startSequencer: mocks.startSequencer }));

const DEVICE_ID = 'toaster-kit-list-1';
const PRESETS = getToasterPresetSummaries();
const TRAYS: Array<[string, string[]]> = [
    ['Machines', ['Blank Flour', 'Sourdough 808', 'Rye 909', 'SP-Twelve Crust', 'Metallic Grain']],
    ['Club', ['House Bread', 'Minimal Rye', 'Garage Crouton', 'DnB Roller', 'Festival Loaf']],
    ['Beats', ['Crusty Lo-Fi', 'Trap Dough', 'Dembow Dough']],
    ['Played', ['Sourdough Acoustic', 'Jazz Crouton', 'World Grain', 'Afro Flour', 'Latin Loaf']],
    ['Texture', ['Ambient Crumb', 'Cinematic Crumb', 'Iron Loaf', 'Glitch Crumb']],
];
const NAMES = TRAYS.flatMap(([, names]) => names);

const kitsKey = (): HTMLElement => screen.getByRole('button', { name: 'Kits' });
const search = (): HTMLElement => screen.getByRole('textbox', { name: 'Search Toaster kits' });
const results = (): HTMLElement => screen.getByRole('region', { name: 'Kit results' });
const rows = (within_: HTMLElement = results()): HTMLElement[] =>
    within(within_).queryAllByRole('button', { name: /^Load kit / });
const listed = (within_?: HTMLElement): string[] =>
    rows(within_).map((row) => row.getAttribute('aria-label')?.replace('Load kit ', '') ?? '');
const trays = (): Array<{ name: string; element: HTMLElement }> =>
    TRAYS.map(([name]) => ({ name, element: within(results()).getByRole('group', { name }) }));
const row = (name: string): HTMLElement => screen.getByRole('button', { name: `Load kit ${name}` });
const count = (): HTMLElement => {
    const box = document.getElementById(kitsKey().getAttribute('aria-controls') ?? '');
    if (!box) {
        throw new Error('The Kits key must name the box it opens');
    }
    return within(box).getByRole('status');
};
const type = (query: string): void => {
    fireEvent.change(search(), { target: { value: query } });
};

function openList(): void {
    registerToasterDevice(DEVICE_ID);
    render(<ToasterPanel deviceId={DEVICE_ID} />);
    fireEvent.click(kitsKey());
}

describe('Toaster kit list layout and search', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    afterEach(() => {
        cleanup();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    it('lists every factory kit once, in five named trays that a wide list sets side by side', () => {
        openList();

        expect(trays().map((tray) => [tray.name, listed(tray.element)])).toEqual(TRAYS);
        expect([...NAMES].sort()).toEqual(PRESETS.map((preset) => preset.name).sort());
        expect(NAMES).toHaveLength(22);
        expect(trays()[0]?.element.parentElement).toHaveClass(
            'grid-cols-1',
            '@min-[434px]:grid-cols-3',
            '@min-[728px]:grid-cols-5'
        );
        expect(count()).toHaveTextContent(/^22 kits$/);
    });

    it('shows only the names, under a drawing that screen readers skip', () => {
        openList();

        for (const { element } of trays()) {
            expect(element.querySelectorAll('svg')).toHaveLength(1);
            expect(element.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
            // The drawing fits its tray's width and keeps its proportions.
            expect(element.querySelector('svg')).toHaveClass('h-auto', 'max-w-full');
            // Its colour, and the heading's: `toasterKitContrast` measures what this class draws.
            expect(element.querySelector('svg')?.parentElement).toHaveClass('toaster-kit-tint', 'text-(--kit-tint)');
        }
        expect(rows().map((kit) => kit.textContent)).toEqual(NAMES);
    });

    it('gives every tray an edge in forced colours, which drop its fill and shadow', () => {
        openList();

        for (const { element } of trays()) {
            expect(element).toHaveClass(...FORCED_EDGE_CLASS_NAME.split(' '));
        }
    });

    it('keeps Play and the pattern picker above the open list, and Play still starts the pattern', () => {
        openList();

        const play = screen.getByRole('button', { name: 'Play' });
        for (const tool of [play, screen.getByRole('group', { name: 'Active pattern' })]) {
            expect(tool.compareDocumentPosition(search())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        }
        fireEvent.click(play);

        expect(mocks.startSequencer).toHaveBeenCalledExactlyOnceWith(DEVICE_ID, expect.any(Number));
        expect(search()).toBeInTheDocument();
    });

    it('describes a kit by its category and whole description, on hover and to a screen reader', () => {
        openList();

        for (const [name, description] of [
            ['Blank Flour', 'Starter: Playable 16-pad starter kit'],
            ['Rye 909', '909: Punchy TR-909 kit — house/techno staple'],
            ['Crusty Lo-Fi', 'Lo-fi: Hip-hop kit with blended lo-fi FX'],
        ] as const) {
            expect(row(name)).toHaveAccessibleDescription(description);
            expect(row(name)).toHaveAttribute('title', description);
        }
    });

    it('marks the chosen kit with a flat fill and a pressed state, and no other kit', () => {
        openList();
        act(() => updateKit(DEVICE_ID, { name: 'Rye 909' }));

        const chosen = rows().filter((kit) => kit.getAttribute('aria-pressed') === 'true');

        expect(chosen.map((kit) => kit.getAttribute('aria-label'))).toEqual(['Load kit Rye 909']);
        expect(chosen[0]).toHaveClass('bg-choice-fill', 'daw-forced-on', 'text-choice');
        for (const kit of rows().filter((candidate) => candidate !== chosen[0])) {
            expect(kit).not.toHaveClass('bg-choice-fill');
            // The pointer's fill is fainter than the chosen one, so that two kits never look loaded.
            expect(kit).not.toHaveClass('hover:bg-choice-fill');
            expect(kit).toHaveClass('hover:bg-choice-fill-hover', 'hover:text-text-secondary');
        }
    });

    it('rings a focused row with one thin line inside its edge, so the list cannot clip it', () => {
        openList();

        for (const kit of rows()) {
            expect(kit).toHaveClass('focus-visible:outline-1', 'focus-visible:-outline-offset-1');
            expect(kit).not.toHaveClass('focus-visible:outline-2');
        }
    });

    it.each([
        { part: 'a name', query: 'rye', found: ['Rye 909', 'Minimal Rye'], says: '2 kits' },
        { part: 'a category', query: 'lofi', found: ['SP-Twelve Crust', 'Crusty Lo-Fi'], says: '2 kits' },
        { part: 'a word of the description', query: 'skippy', found: ['Garage Crouton'], says: '1 kit' },
    ])('finds kits by $part and says how many', ({ query, found, says }) => {
        openList();
        const status = count();

        type(query);

        expect(listed()).toEqual(found);
        expect(status).toHaveTextContent(new RegExp(`^${says}$`));
    });

    it('says so when no kit matches', () => {
        openList();

        type('zzzz');

        expect(rows()).toEqual([]);
        expect(within(results()).getByText('No kits match your search.')).toBeInTheDocument();
        expect(count()).toHaveTextContent(/^0 kits$/);
    });

    it.each(['rye', 'skippy', 'zzzz'])('holds the room of the longest count behind the count for %s', (query) => {
        openList();
        const room = count().previousElementSibling;

        type(query);

        expect(room).toHaveTextContent(/^22 kits$/);
        expect(room).toHaveAttribute('aria-hidden', 'true');
        // Both in one grid cell, so the wider of the two sets the width.
        expect(room).toHaveClass('invisible', 'col-start-1', 'row-start-1');
        expect(count()).toHaveClass('col-start-1', 'row-start-1');
        expect(count().parentElement).toHaveClass('grid', 'justify-items-end');
    });

    it('stands the no-match message where the first name would, with the side padding of a row', () => {
        openList();
        expect(row('Blank Flour')).toHaveClass('px-[7px]', 'h-9', 'leading-4');
        const names = row('Blank Flour').parentElement;

        type('zzzz');

        const message = screen.getByText('No kits match your search.');
        // A row is 36px high with its 16px line in the middle, so the line starts 10px down.
        expect(message).toHaveClass('px-[7px]', 'leading-4', 'pt-2.5');
        expect(message.parentElement).toBe(names);
    });

    it('keeps every tray in its place during a search, and dims the ones without a hit', () => {
        openList();
        const places = trays().map(({ element }) => element);

        type('rye');

        expect(trays().map(({ element }) => element)).toEqual(places);
        expect(trays().map(({ element }) => listed(element))).toEqual([['Rye 909'], ['Minimal Rye'], [], [], []]);
        const isDimmed = ({ element }: { element: HTMLElement }): boolean => {
            const heading = within(element).getByRole('heading');
            const isDrawingDim = element.querySelector('svg')?.classList.contains('opacity-40');
            expect(heading.classList.contains('text-text-tertiary')).toBe(isDrawingDim);
            return isDrawingDim === true;
        };
        expect(trays().map(isDimmed)).toEqual([false, false, true, true, true]);

        type('');

        expect(trays().map(isDimmed)).toEqual([false, false, false, false, false]);
    });

    it('clears a search on the first Escape and closes the list on the second', () => {
        openList();
        type('skippy');

        const first = fireEvent.keyDown(search(), { key: 'Escape' });

        expect(first).toBe(false);
        expect(search()).toHaveValue('');
        expect(listed()).toEqual(NAMES);

        const second = fireEvent.keyDown(search(), { key: 'Escape' });

        expect(second).toBe(false);
        expect(screen.queryByRole('textbox', { name: 'Search Toaster kits' })).not.toBeInTheDocument();
        expect(kitsKey()).toHaveFocus();
    });

    it('closes on one Escape from a kit row, even with a search typed', () => {
        openList();
        type('rye');

        fireEvent.keyDown(row('Rye 909'), { key: 'Escape' });

        expect(screen.queryByRole('textbox', { name: 'Search Toaster kits' })).not.toBeInTheDocument();
        expect(kitsKey()).toHaveFocus();
    });

    it('stays open after a kit is loaded, so the next one can be tried', () => {
        openList();

        fireEvent.click(row('Rye 909'));
        fireEvent.click(row('Trap Dough'));

        expect(mocks.selectToasterFactoryKit.mock.calls).toEqual(
            ['Rye 909', 'Trap Dough'].map((name) => [DEVICE_ID, PRESETS.find((preset) => preset.name === name)?.id])
        );
        expect(listed()).toEqual(NAMES);
    });
});
