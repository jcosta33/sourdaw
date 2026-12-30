/**
 * The preset list's text, measured from the classes it renders and the shipped tokens: on both ends of the
 * faceplate's gradient, on the chosen key's and row's fill, and on the search field's floor.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { readColour } from '#/styles/testing/surfaceBackdrops';
import { contrastRatio, mix, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { PresetBrowser } from '../PresetBrowser';

const PLATE_ENDS = ['--surface-plate-top', '--surface-base'];

const PRESETS = [
    { id: 'p1', name: 'Loaded One', category: 'lead', tags: ['analog', 'warm'] },
    { id: 'p2', name: 'Other One', category: 'bass', tags: ['warm'] },
];

function renderBrowser(search = ''): void {
    render(
        <PresetBrowser
            currentPresetId="p1"
            userPatches={[]}
            presets={PRESETS}
            filter={{
                search,
                category: 'all',
                selectedTag: 'warm',
                pressedTag: null,
                setSearch: vi.fn(),
                chooseCategory: vi.fn(),
                toggleTag: vi.fn(),
            }}
            onLoadPreset={vi.fn()}
        />
    );
}

const color = (theme: Theme, name: string) => readThemeToken(theme, `--color-${name}`);

/** The colour token an element's resting class prints it in. */
function inkOf(element: Element): string {
    const ink = ['choice-idle', 'text-tertiary', 'text-secondary'].find((token) =>
        element.classList.contains(`text-${token}`)
    );
    if (!ink) {
        throw new Error(`No known text colour on ${element.className}`);
    }
    return ink;
}

/** The choice fill's tint over an opaque ground. */
function filled(theme: Theme, ground: string): string {
    const fill = readColour(theme, 'var(--color-choice-fill)');
    return mix(fill.hex, ground, fill.alpha);
}

describe.each(THEMES)('preset list contrast in the %s theme', (theme) => {
    it.each([
        ['a chosen category', 'All'],
        ['a chosen tag', 'warm'],
        ['the loaded preset', 'Loaded One'],
    ])('keeps %s at 4.5:1 on its fill', (_what, name) => {
        renderBrowser();

        expect(screen.getByRole('button', { name })).toHaveClass('text-choice', 'bg-choice-fill');
        for (const end of PLATE_ENDS) {
            const ground = filled(theme, readThemeToken(theme, end));
            expect(contrastRatio(color(theme, 'choice'), ground), end).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps a preset name that is not chosen at 4.5:1, brighter still under the pointer', () => {
        renderBrowser();
        const row = screen.getByRole('button', { name: 'Other One' });

        expect(row).toHaveClass('text-text-secondary', 'hover:text-text-primary');
        for (const end of PLATE_ENDS) {
            const plate = readThemeToken(theme, end);
            const resting = contrastRatio(color(theme, 'text-secondary'), plate);
            expect(resting, end).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(color(theme, 'text-primary'), plate), end).toBeGreaterThan(resting);
        }
    });

    it('never prints a preset name quieter than its category', () => {
        renderBrowser();
        const row = screen.getByRole('button', { name: 'Other One' });
        const category = screen.getByRole('heading', { name: 'Bass' });

        for (const end of PLATE_ENDS) {
            const plate = readThemeToken(theme, end);
            const strength = (element: Element) => contrastRatio(color(theme, inkOf(element)), plate);
            expect(strength(row), end).toBeGreaterThanOrEqual(strength(category));
        }
    });

    it.each([
        ['a category', 'Bass'],
        ['a tag', 'analog'],
    ])('keeps %s that is not chosen at 4.5:1', (_what, name) => {
        renderBrowser();

        expect(screen.getByRole('button', { name })).toHaveClass('text-choice-idle');
        for (const end of PLATE_ENDS) {
            const ground = readThemeToken(theme, end);
            expect(contrastRatio(color(theme, 'choice-idle'), ground), end).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the category headings and the count at 4.5:1', () => {
        renderBrowser();
        const headings = screen.getAllByRole('heading', { level: 3 });
        const count = screen.getByText('2 presets');

        expect(screen.getByRole('button', { name: 'Loaded One' })).toHaveTextContent(/^Loaded One$/u);
        expect(headings.map((heading) => heading.textContent)).toEqual(['Bass', 'Lead']);
        for (const text of [...headings, count]) {
            expect(text).toHaveClass('text-text-tertiary');
        }
        for (const end of PLATE_ENDS) {
            const plate = readThemeToken(theme, end);
            expect(contrastRatio(color(theme, 'text-tertiary'), plate), end).toBeGreaterThanOrEqual(4.5);
        }
    });

    it("keeps the search field's placeholder at 4.5:1", () => {
        renderBrowser();

        const field = screen.getByRole('textbox', { name: 'Search presets' });
        expect(field).toHaveClass('daw-recess', 'placeholder:text-text-tertiary');
        expect(contrastRatio(color(theme, 'text-tertiary'), color(theme, 'recess-floor'))).toBeGreaterThanOrEqual(4.5);
    });

    it('keeps the empty message at 4.5:1', () => {
        renderBrowser('zzzz');

        expect(screen.getByRole('status')).toHaveClass('text-muted-foreground');
        for (const end of PLATE_ENDS) {
            const plate = readThemeToken(theme, end);
            expect(contrastRatio(color(theme, 'muted-foreground'), plate), end).toBeGreaterThanOrEqual(4.5);
        }
    });
});
