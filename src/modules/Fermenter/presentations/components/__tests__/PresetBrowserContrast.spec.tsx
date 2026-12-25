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
                setSearch: vi.fn(),
                chooseCategory: vi.fn(),
                toggleTag: vi.fn(),
            }}
            onLoadPreset={vi.fn()}
        />
    );
}

const color = (theme: Theme, name: string) => readThemeToken(theme, `--color-${name}`);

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

    it.each([
        ['a category', 'Bass'],
        ['a tag', 'analog'],
        ['a preset name', 'Other One'],
    ])('keeps %s that is not chosen at 4.5:1', (_what, name) => {
        renderBrowser();

        expect(screen.getByRole('button', { name })).toHaveClass('text-choice-idle');
        for (const end of PLATE_ENDS) {
            const ground = readThemeToken(theme, end);
            expect(contrastRatio(color(theme, 'choice-idle'), ground), end).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the category beside a name and the count at 4.5:1', () => {
        renderBrowser();
        const loadedCategory = screen.getByRole('button', { name: 'Loaded One' }).lastElementChild;
        const count = screen.getByText('2 presets');

        expect(loadedCategory).toHaveTextContent('Lead');
        expect(loadedCategory).toHaveClass('text-text-tertiary');
        expect(count).toHaveClass('text-text-tertiary');
        for (const end of PLATE_ENDS) {
            const plate = readThemeToken(theme, end);
            expect(contrastRatio(color(theme, 'text-tertiary'), plate), end).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(color(theme, 'text-tertiary'), filled(theme, plate)), end).toBeGreaterThanOrEqual(4.5);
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
