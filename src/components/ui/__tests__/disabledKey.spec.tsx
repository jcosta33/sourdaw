import { type FormEvent } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { utilityBody } from '#/styles/testing/controlSurfaces';
import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';
import { readStylesheet } from '#/styles/testing/readStylesheet';
import { surfaceBackdrops } from '#/styles/testing/surfaceBackdrops';
import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';

import { Button } from '../button';

const QUIET_VARIANTS = ['default', 'segment', 'row', 'ghost', 'ghost-danger', 'destructive', 'link'] as const;

const quietRules = stylesheetRules().filter((rule) => rule.selector.includes('daw-key-quiet'));

/** The properties that the disabled look sets on an element outside forced colours, pseudo elements apart. */
function quietDeclarations(element: Element): ReadonlyMap<string, string> {
    const matching = quietRules.filter(
        (rule) => rule.conditional.length === 0 && !rule.selector.includes('::') && element.matches(rule.selector)
    );
    return new Map(
        matching.flatMap((rule) => rule.declarations.map(({ property, value }) => [property, value] as const))
    );
}

/** The colour the disabled look gives an element under forced colours: its last matching rule wins. */
function forcedColour(element: Element): string | undefined {
    const matching = quietRules.filter(
        (rule) =>
            rule.conditional.includes('@media (forced-colors: active)') &&
            !rule.selector.includes('::') &&
            element.matches(rule.selector)
    );
    return matching.flatMap((rule) => rule.declarations).findLast(({ property }) => property === 'color')?.value;
}

/** Every `box-shadow` a lamp is given, by the lamp utilities and by the plain rules of a key's dot. */
function lampShadows(): string[] {
    const css = readStylesheet('src/styles/main.css');
    const utilities = Array.from(css.matchAll(/^@utility (daw-(?:lamp|led|bulb)[\w-]*)/gmu), ([, name = '']) =>
        utilityBody(name)
    );
    const fromUtilities = utilities.flatMap((body) =>
        Array.from(body.matchAll(/box-shadow:\s*([^;]+);/gu), ([, value = '']) => value)
    );
    const lampRules = stylesheetRules().filter((rule) => rule.selector.includes('.daw-lamp'));
    const lampDeclarations = lampRules.flatMap((rule) => rule.declarations);
    const shadowDeclarations = lampDeclarations.filter(({ property }) => property === 'box-shadow');
    const fromRules = shadowDeclarations.map(({ value }) => value);
    return [...fromUtilities, ...fromRules];
}

/** The layers of a `box-shadow`, with each colour function folded away so that its commas don't split one. */
function shadowLayers(shadow: string): string[] {
    let folded = shadow;
    while (folded.includes('(')) {
        folded = folded.replaceAll(/[\w-]*\([^()]*\)/gu, 'colour');
    }
    return folded.split(',').map((layer) => layer.trim());
}

/** A layer cast outward with a blur, which is its third length. */
function isBlurredOuter(layer: string): boolean {
    const parts = layer.split(/\s+/u);
    const [, , blur = '0'] = parts.filter((part) => /^-?[\d.]+(?:px)?$/u.test(part));
    return !parts.includes('inset') && Number.parseFloat(blur) > 0;
}

describe('a lamp', () => {
    it('has no glow: no lamp rule casts a blurred outer shadow', () => {
        const shadows = lampShadows();

        // The dot of a key, the bulb of a switch and the LED are each seated by a shadow.
        expect(shadows).toHaveLength(3);
        expect(shadows.flatMap(shadowLayers).filter(isBlurredOuter)).toEqual([]);
    });
});

describe('a disabled key', () => {
    it.each(QUIET_VARIANTS)('keeps its full strength as a %s key', (variant) => {
        render(
            <Button type="button" variant={variant} disabled>
                Delete
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Delete' });
        expect(button).toHaveClass('daw-key-quiet', 'disabled:opacity-100');
        expect(button).not.toHaveClass('disabled:opacity-50');
    });

    it('leaves the brass key its own disabled look', () => {
        render(
            <Button type="button" variant="primary" disabled>
                Generate
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Generate' });
        expect(button).toHaveClass('disabled:bg-surface-inset', 'disabled:daw-flush');
        expect(button).not.toHaveClass('daw-key-quiet');
    });

    it.each(QUIET_VARIANTS)('quiets the label and icon of a %s key over a colour the caller set', (variant) => {
        render(
            <Button type="button" variant={variant} className="text-state-danger" disabled aria-pressed>
                <svg data-testid="icon" className="text-state-success" />
                Delete
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Delete' });
        const quietColour = 'var(--quiet-label, var(--color-label-unavailable))';
        expect(quietDeclarations(button).get('color')).toBe(quietColour);
        expect(quietDeclarations(screen.getByTestId('icon')).get('color')).toBe(quietColour);
    });

    it('states the look outside every layer, so that no utility outranks it', () => {
        const css = readStylesheet('src/styles/main.css').replaceAll(/\/\*[\s\S]*?\*\//gu, '');
        const before = css.slice(0, css.indexOf('button.daw-key-quiet:disabled'));

        expect(before.length).toBeGreaterThan(0);
        expect(before.split('{')).toHaveLength(before.split('}').length);
    });

    it.each(['default', 'destructive'] as const)('lays a %s key flat, one that is on included', (variant) => {
        render(
            <Button type="button" variant={variant} disabled aria-pressed>
                Loop
            </Button>
        );

        const declarations = quietDeclarations(screen.getByRole('button', { name: 'Loop' }));
        expect(declarations.get('background-color')).toBe('transparent');
        expect(declarations.has('--tw-shadow')).toBe(true);
    });

    it('takes the red off a destructive key, its lamp included', () => {
        render(
            <Button type="button" variant="destructive" disabled aria-pressed>
                Delete
            </Button>
        );

        const declarations = quietDeclarations(screen.getByRole('button', { name: 'Delete' }));
        expect(declarations.get('--lamp')).toBe('var(--color-lamp)');
    });

    it.each(['ghost', 'ghost-danger', 'link', 'row'] as const)('gives a %s key no outline or fill', (variant) => {
        render(
            <Button type="button" variant={variant} disabled>
                More
            </Button>
        );

        const declarations = quietDeclarations(screen.getByRole('button', { name: 'More' }));
        expect(declarations.has('--tw-shadow')).toBe(false);
        expect(declarations.has('background-color')).toBe(false);
    });

    it.each(['segment', 'row'] as const)('leaves a chosen %s the look that says it is chosen', (variant) => {
        render(
            <Button type="button" variant={variant} disabled aria-pressed>
                Stereo
            </Button>
        );

        const declarations = quietDeclarations(screen.getByRole('button', { name: 'Stereo' }));
        expect(declarations.has('--tw-shadow')).toBe(false);
        expect(declarations.has('background-color')).toBe(false);
    });

    it.each(['default', 'ghost'] as const)('keeps a flat fill on the chosen %s key of a group', (variant) => {
        render(
            <Button type="button" variant={variant} disabled role="radio" aria-checked>
                Draw
            </Button>
        );

        const declarations = quietDeclarations(screen.getByRole('radio', { name: 'Draw' }));
        expect(declarations.get('background-color')).toBe('var(--color-choice-fill)');
    });

    it('quiets the underline of a link with its label', () => {
        render(
            <Button type="button" variant="link" disabled>
                Learn more
            </Button>
        );

        const declarations = quietDeclarations(screen.getByRole('button', { name: 'Learn more' }));
        expect(declarations.get('text-decoration-color')).toBe('currentcolor');
    });

    it.each([
        { colours: 'the app’s own', root: 'dark', conditional: false },
        { colours: 'the app’s own light', root: 'light', conditional: false },
        { colours: 'forced', root: 'dark', conditional: true },
    ])('looks the same when it stays focusable, in $colours colours', ({ root, conditional }) => {
        document.documentElement.classList.add(root);
        render(
            <>
                <Button type="button" disabled>
                    Gone
                </Button>
                <Button type="button" unavailable>
                    Held
                </Button>
                <Button type="button" unavailable={false}>
                    Usable
                </Button>
            </>
        );
        const rules = quietRules.filter(
            (rule) => rule.conditional.includes('@media (forced-colors: active)') === conditional
        );
        const lookOf = (name: string): Record<string, string> => {
            const element = screen.getByRole('button', { name });
            const matching = rules.filter((rule) => !rule.selector.includes('::') && element.matches(rule.selector));
            const declarations = matching.flatMap((rule) => rule.declarations);
            return Object.fromEntries(declarations.map(({ property, value }) => [property, value]));
        };
        const disabled = lookOf('Gone');
        const held = lookOf('Held');
        const usable = lookOf('Usable');
        document.documentElement.classList.remove(root);

        expect(Object.keys(disabled)).not.toEqual([]);
        expect(held).toMatchObject(disabled);
        expect(usable).toEqual({});
    });

    it('cancels a mouse press on a key that stays focusable, and leaves one on a usable key alone', () => {
        const onMouseDown = vi.fn();
        render(
            <>
                <Button type="button" unavailable onMouseDown={onMouseDown}>
                    Held
                </Button>
                <Button type="button" onMouseDown={onMouseDown}>
                    Usable
                </Button>
            </>
        );

        expect(fireEvent.mouseDown(screen.getByRole('button', { name: 'Held' }))).toBe(false);
        expect(onMouseDown).not.toHaveBeenCalled();
        expect(fireEvent.mouseDown(screen.getByRole('button', { name: 'Usable' }))).toBe(true);
        expect(onMouseDown).toHaveBeenCalledOnce();
    });

    it('takes the system grey under forced colours', () => {
        render(
            <Button type="button" variant="ghost" disabled>
                <svg data-testid="icon" />
                Delete
            </Button>
        );

        const greyed = quietRules.filter(
            (rule) =>
                rule.conditional.includes('@media (forced-colors: active)') &&
                rule.declarations.some(({ property, value }) => property === 'color' && value === 'GrayText')
        );
        const button = screen.getByRole('button', { name: 'Delete' });
        const icon = screen.getByTestId('icon');
        expect(greyed.some((rule) => button.matches(rule.selector))).toBe(true);
        expect(greyed.some((rule) => icon.matches(rule.selector))).toBe(true);
    });

    it('leaves what is chosen in the text colour under forced colours, its icon included', () => {
        render(
            <>
                <Button type="button" variant="segment" disabled aria-pressed>
                    <svg data-testid="chosen-icon" />
                    Stereo
                </Button>
                <Button type="button" variant="row" disabled aria-current="page">
                    Drum Bus
                </Button>
                <Button type="button" variant="ghost" disabled className="daw-quiet-chosen">
                    Before
                </Button>
                <Button type="button" variant="segment" disabled aria-pressed={false}>
                    <svg data-testid="idle-icon" />
                    Mono
                </Button>
            </>
        );

        expect(forcedColour(screen.getByRole('button', { name: 'Stereo' }))).toBe('CanvasText');
        expect(forcedColour(screen.getByTestId('chosen-icon'))).toBe('CanvasText');
        expect(forcedColour(screen.getByRole('button', { name: 'Drum Bus' }))).toBe('CanvasText');
        expect(forcedColour(screen.getByRole('button', { name: 'Before' }))).toBe('CanvasText');
        expect(forcedColour(screen.getByRole('button', { name: 'Mono' }))).toBe('GrayText');
        expect(forcedColour(screen.getByTestId('idle-icon'))).toBe('GrayText');
    });
});

describe('an unavailable key', () => {
    it('stays in the Tab order and takes no click', () => {
        const onClick = vi.fn();
        render(
            <Button type="button" unavailable onClick={onClick}>
                Export
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Export' });
        button.focus();
        fireEvent.click(button);

        expect(button).toHaveFocus();
        expect(button).toHaveAttribute('aria-disabled', 'true');
        expect(button).not.toHaveAttribute('disabled');
        expect(onClick).not.toHaveBeenCalled();
    });

    it('does not submit its form, which it does once it can be used', () => {
        const onSubmit = vi.fn((event: FormEvent) => event.preventDefault());
        const form = (unavailable: boolean) => (
            <form onSubmit={onSubmit}>
                <Button type="submit" unavailable={unavailable}>
                    Export
                </Button>
            </form>
        );
        const { rerender } = render(form(true));

        fireEvent.click(screen.getByRole('button', { name: 'Export' }));
        expect(onSubmit).not.toHaveBeenCalled();

        rerender(form(false));
        fireEvent.click(screen.getByRole('button', { name: 'Export' }));
        expect(onSubmit).toHaveBeenCalledOnce();
    });

    it('takes its click and claims nothing while it can be used', () => {
        const onClick = vi.fn();
        render(
            <Button type="button" unavailable={false} onClick={onClick}>
                Export
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Export' });
        fireEvent.click(button);

        expect(button).not.toHaveAttribute('aria-disabled');
        expect(quietDeclarations(button).has('color')).toBe(false);
        expect(onClick).toHaveBeenCalledOnce();
    });

    it('keeps a thin foot under forced colours, so that pressing it does not look like an answer', () => {
        render(
            <Button type="button" unavailable>
                Export
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Export' });
        const forced = quietRules.filter(
            (rule) =>
                rule.conditional.includes('@media (forced-colors: active)') &&
                !rule.selector.includes('::') &&
                button.matches(rule.selector)
        );
        const feet = forced
            .flatMap((rule) => rule.declarations)
            .filter(({ property }) => property === 'border-bottom-width');
        expect(feet.map(({ value }) => value)).toEqual(['1px']);
    });

    it('is drawn as a disabled key is: quiet, and flat on its sheet', () => {
        render(
            <>
                <Button type="button" unavailable>
                    Export
                </Button>
                <Button type="button" disabled>
                    Delete
                </Button>
            </>
        );

        const unavailable = quietDeclarations(screen.getByRole('button', { name: 'Export' }));
        const disabled = quietDeclarations(screen.getByRole('button', { name: 'Delete' }));
        for (const property of ['color', '--tw-shadow', 'background-color']) {
            expect(unavailable.get(property)).toBeDefined();
            expect(unavailable.get(property)).toBe(disabled.get(property));
        }
    });
});

/** Every ground a key can lie on: the sheets, the dialog and menu, the wells and the control strip. */
function grounds(theme: Theme): string[] {
    const tokens = [
        '--surface-base',
        '--surface-default',
        '--surface-plate-top',
        '--surface-raised',
        '--surface-overlay',
        '--surface-dialog',
        '--color-bg-recess',
        '--color-bg-panelInset',
        '--color-key-bottom',
    ];
    return [...tokens.map((token) => readThemeToken(theme, token)), ...surfaceBackdrops(theme, 'daw-control-strip')];
}

/** `--color-choice-fill` is a tint, so its colour depends on what is under it. */
function filled(theme: Theme, ground: string): string {
    const tint = /^rgb\((\d+) (\d+) (\d+) \/ (\d*\.?\d+)\)$/u.exec(readThemeToken(theme, '--color-choice-fill'));
    if (tint === null) {
        throw new Error('--color-choice-fill is not a tint');
    }
    const [, red, green, blue, alpha] = tint;
    const hex = [red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('');
    return mix(`#${hex}`, ground, Number(alpha));
}

/** The label on the chosen fill: the idle colour, stepped toward the chosen one as `main.css` mixes it. */
function filledLabel(theme: Theme): string {
    const mixed = quietRules
        .flatMap((rule) => rule.declarations)
        .find(({ property }) => property === '--quiet-label')?.value;
    const share =
        /^color-mix\(in srgb, var\(--color-choice-idle\) (\d+)%, var\(--color-choice\)\)$/u.exec(mixed ?? '')?.[1] ??
        '';
    if (share === '') {
        throw new Error(`Cannot read the label on the chosen fill from ${String(mixed)}`);
    }
    return mix(
        readThemeToken(theme, '--color-choice-idle'),
        readThemeToken(theme, '--color-choice'),
        Number(share) / 100
    );
}

/** Every ground of an unavailable label: the key grounds, the recess floor, the tray and the floating menu. */
function labelGrounds(theme: Theme): string[] {
    // The silver sheet is not a token yet, and only the light theme has one.
    const silverSheet = theme === 'light' ? ['#e0ddd8'] : [];
    return [
        ...grounds(theme),
        readThemeToken(theme, '--color-recess-floor'),
        readThemeToken(theme, '--color-bg-tray'),
        ...surfaceBackdrops(theme, 'daw-floating-surface'),
        ...silverSheet,
    ];
}

/** The colour that `main.css` gives a disabled key when nothing on it is chosen. */
function unavailableLabel(theme: Theme): string {
    const colour = quietRules
        .flatMap((rule) => rule.declarations)
        .find(({ property, value }) => property === 'color' && value.startsWith('var(--quiet-label'))?.value;
    const token = /^var\(--quiet-label, var\((--[\w-]+)\)\)$/u.exec(colour ?? '')?.[1];
    if (token === undefined) {
        throw new Error(`Cannot read the unavailable label from ${String(colour)}`);
    }
    return readThemeToken(theme, token);
}

describe('the label of a disabled key', () => {
    it.each(THEMES)('reads at 3:1 on every ground (%s)', (theme) => {
        const label = unavailableLabel(theme);

        expect(labelGrounds(theme).filter((ground) => contrastRatio(label, ground) < 3)).toEqual([]);
    });

    it('is told apart from the label of a key that can be used, in light', () => {
        const ratio = contrastRatio(unavailableLabel('light'), readThemeToken('light', '--color-text-secondary'));

        expect(ratio).toBeGreaterThanOrEqual(1.8);
    });

    it.each(['segment', 'row'] as const)('keeps a chosen %s the label colour of a value', (variant) => {
        render(
            <Button type="button" variant={variant} disabled aria-pressed>
                Stereo
            </Button>
        );

        const declarations = quietDeclarations(screen.getByRole('button', { name: 'Stereo' }));
        expect(declarations.get('--quiet-label')).toMatch(/^color-mix\(in srgb, var\(--color-choice-idle\)/u);
    });

    it.each(THEMES)('reads at 4.5:1 on the chosen fill over every ground (%s)', (theme) => {
        const label = filledLabel(theme);
        const faces = grounds(theme).map((ground) => filled(theme, ground));

        expect(faces.filter((face) => contrastRatio(label, face) < 4.5)).toEqual([]);
    });

    it.each(THEMES)('stays well apart from the label of a chosen key that can be used (%s)', (theme) => {
        const ratio = contrastRatio(filledLabel(theme), readThemeToken(theme, '--color-choice'));

        expect(ratio).toBeGreaterThanOrEqual(2);
    });
});

describe('a preset step that cannot be taken', () => {
    const steps = [
        { state: 'disabled', props: { disabled: true }, colourClass: 'disabled:text-label-unavailable' },
        { state: 'refused', props: { stepDisabledReason: 'Locked.' }, colourClass: 'text-label-unavailable' },
    ];

    it.each(THEMES.flatMap((theme) => steps.map((step) => ({ theme, ...step }))))(
        'reads at 3:1 in its recess while $state ($theme)',
        ({ theme, props, colourClass }) => {
            render(
                <DevicePresetSlot
                    name="Drum Bus"
                    onPrevious={() => {}}
                    onNext={() => {}}
                    previousLabel="Previous preset"
                    nextLabel="Next preset"
                    {...props}
                />
            );

            expect(screen.getByRole('button', { name: 'Previous preset' })).toHaveClass(colourClass);
            const label = readThemeToken(theme, '--color-label-unavailable');
            const floor = readThemeToken(theme, '--color-recess-floor');
            expect(contrastRatio(label, floor)).toBeGreaterThanOrEqual(3);
        }
    );
});
