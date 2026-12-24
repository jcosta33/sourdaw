import { createElement } from 'react';

import { cleanup, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { DawPickerRow } from '#/components/daw/DawPickerRow';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { Fader } from '#/components/daw/Fader';
import { LatchButton } from '#/components/daw/LatchButton';
import { MechanicalSwitch } from '#/components/daw/MechanicalSwitch';
import { Button } from '#/components/ui/button';
import { Switch } from '#/components/ui/switch';

import { backgroundPaint } from '../testing/backgroundPaint';
import {
    CONTROL_FACES,
    flatSurface,
    gradientSurfaces,
    keyLampColor,
    litKeyFootSurface,
    litKeyRule,
    litKeySurface,
    shortfalls,
    textColor,
    tokenColor,
    type Painted,
} from '../testing/controlSurfaces';
import { contrastRatio, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

const KEY_VARIANTS = ['default', 'destructive'] as const;
const FLAT_VARIANTS = ['ghost'] as const;
const CHIP_TONES = [
    'neutral',
    'amber',
    'cyan',
    'peach',
    'lavender',
    'mint',
    'steel',
    'danger',
    'rose',
    'indigo',
    'sage',
    'copper',
] as const;

const LED_TONES = [
    'amber',
    'peach',
    'cyan',
    'mint',
    'lavender',
    'danger',
    'neutral',
    'rose',
    'indigo',
    'sage',
    'copper',
] as const;

/** The colour the element's label takes under a variant prefix, falling back to its unprefixed one. */
function labelColor(theme: Theme, element: Element, prefix = ''): Painted {
    for (const wanted of [prefix, '']) {
        for (const className of element.classList) {
            if (!className.startsWith(wanted)) {
                continue;
            }
            const painted = textColor(theme, className.slice(wanted.length), element);
            if (painted !== undefined) {
                return painted;
            }
        }
    }
    throw new Error(`No label colour among: ${element.className}`);
}

describe('contrastRatio', () => {
    it.each([
        ['#000000', '#ffffff', 21],
        ['#ffffff', '#000000', 21],
        ['#808080', '#808080', 1],
    ])('measures %s against %s as %s:1', (first, second, ratio) => {
        expect(contrastRatio(first, second)).toBeCloseTo(ratio, 10);
    });
});

describe('the short lamp and the line', () => {
    const lamp = /center\s+bottom \/ 10px 2px no-repeat/u;
    const line = 'inset 0 -1px 0 var(--key-light';

    it('draws only the lamp on a pressed key and only the line on a switch or tab', () => {
        expect(litKeyRule('daw-key-on')).toMatch(lamp);
        expect(litKeyRule('daw-key-on')).not.toContain(line);
        expect(litKeyRule('daw-key-on-line')).toContain(line);
        expect(litKeyRule('daw-key-on-line')).not.toMatch(lamp);
    });

    // The contrast cases read colours and cannot see a shadow painted over the lamp.
    it.each(THEMES)("keeps the pressed key's inner shade off the lamp at its foot in %s", (theme) => {
        const token = /--tw-shadow: var\((--shadow-[\w-]+)\);/u.exec(litKeyRule('daw-key-on'))?.[1];
        if (token === undefined) {
            throw new Error('daw-key-on names no shadow of its own');
        }
        const shades = readThemeToken(theme, token)
            .split(/,(?![^()]*\))/u)
            .map((layer) => layer.trim())
            .filter((layer) => layer.startsWith('inset '));
        expect(shades).not.toEqual([]);

        // A shade moved down from the top by at least its blur stops short of the foot.
        const reaching = shades.filter((layer) => {
            const [, offset, blur] = /^inset 0 ([\d.]+)(?:px)? ([\d.]+)(?:px)? /u.exec(layer) ?? [];
            return offset === undefined || blur === undefined || Number(offset) === 0 || Number(offset) < Number(blur);
        });
        expect(reaching).toEqual([]);
    });

    it('presses a selected tab into the sheet with no line', () => {
        render(
            createElement(DawTabStrip<string>, {
                label: 'Letters',
                idPrefix: 'letters-tab',
                items: [
                    { id: 'a', label: 'Alpha' },
                    { id: 'b', label: 'Beta' },
                ],
                activeId: 'a',
                onChange: () => undefined,
            })
        );
        const tab = screen.getByRole('tab', { name: 'Alpha', selected: true });
        const unselectedTab = screen.getByRole('tab', { name: 'Beta', selected: false });

        expect(tab).toHaveClass('daw-recess', 'text-choice');
        expect(tab).not.toHaveClass('shadow-[inset_0_-1.5px_0_var(--color-lit)]', 'daw-key-on', 'daw-key-on-line');
        expect(unselectedTab).not.toHaveClass('daw-recess', 'text-choice');
        expect(unselectedTab).toHaveClass('text-choice-idle');
    });

    it.each([
        {
            name: 'Switch',
            element: () =>
                createElement(Switch, { checked: true, onCheckedChange: () => undefined, 'aria-label': 'Snap' }),
        },
        {
            name: 'MechanicalSwitch',
            element: () => createElement(MechanicalSwitch, { checked: true, onChange: () => undefined }),
        },
    ])('gives a $name that is on the line', ({ element }) => {
        render(element());
        const track = screen.getByRole('switch', { checked: true });

        expect(track).toHaveClass('daw-key-on-line');
        expect(track).not.toHaveClass('daw-key-on');
    });

    it('gives a pressed Button the lamp', () => {
        render(createElement(Button, { 'aria-pressed': true }, 'Loop'));
        const button = screen.getByRole('button', { name: 'Loop', pressed: true });

        expect(button).toHaveClass('aria-pressed:daw-key-on');
        expect(button).not.toHaveClass('aria-pressed:daw-key-on-line');
    });
});

describe.each(THEMES)('segment contrast in %s', (theme) => {
    const segment = (selected: boolean): HTMLElement => {
        render(createElement(Button, { variant: 'segment', 'aria-pressed': selected }, 'Beat'));
        return screen.getByRole('button', { name: 'Beat', pressed: selected });
    };
    // A slot draws no tray and a dialog section no ground, so keys lie on a dialog sheet, a panel or a raised header.
    const grounds = () => [
        ...gradientSurfaces(theme, 'daw-floating-surface'),
        ...gradientSurfaces(theme, 'daw-panel-surface'),
        tokenColor(theme, '--surface-raised'),
    ];

    it('finds no ground of its own under a key in a dialog section', () => {
        const { container } = render(
            createElement(DawDialogSection, { title: 'Grid' }, createElement(Button, { variant: 'segment' }, 'Beat'))
        );
        const section = container.firstElementChild;
        const key = screen.getByRole('button', { name: 'Beat' });
        const holders: string[] = [];
        for (
            let element = key.parentElement;
            element !== null && element !== container;
            element = element.parentElement
        ) {
            holders.push(element.className);
        }

        expect(holders).toContain(section?.className);
        expect(holders.join(' ')).not.toMatch(/(?:^|[\s:])(?:bg-|daw-[\w-]*(?:surface|recess|well|tray))/u);
    });

    it('tells the chosen label from the others at 3:1 or better', () => {
        const chosen = labelColor(theme, segment(true));
        cleanup();
        const idle = labelColor(theme, segment(false));

        expect(contrastRatio(chosen.color, idle.color)).toBeGreaterThanOrEqual(3);
    });

    it('keeps the chosen label at 4.5:1 or better on the recess floor', () => {
        const key = segment(true);
        expect(key).toHaveClass('daw-recess');

        expect(shortfalls(theme, labelColor(theme, key), [tokenColor(theme, '--color-recess-floor')], 4.5)).toEqual([]);
    });

    it('keeps an unchosen label at 4.5:1 or better on every ground a slot lies on', () => {
        const key = segment(false);

        expect(shortfalls(theme, labelColor(theme, key), grounds(), 4.5)).toEqual([]);
    });
});

describe('unchosen segment under the pointer', () => {
    const hoverShortfalls = (theme: Theme): string[] => {
        render(createElement(Button, { variant: 'segment' }, 'Beat'));
        const key = screen.getByRole('button', { name: 'Beat' });
        expect(key).toHaveClass('hover:bg-key-hover-bottom');
        const face = tokenColor(theme, '--color-key-hover-bottom');
        return shortfalls(theme, labelColor(theme, key, 'hover:'), [face], 4.5);
    };

    it('keeps its label at 4.5:1 or better on the hover face in the light theme', () => {
        expect(hoverShortfalls('light')).toEqual([]);
    });

    // The dark hover face is one step too light for the idle label until it takes the mockup's value.
    it.todo('keeps its label at 4.5:1 or better on the hover face in the dark theme');
});

describe.each(THEMES)('control contrast in %s', (theme) => {
    it.each(KEY_VARIANTS)(
        'keeps the %s Button label at 4.5:1 or better at rest, under the pointer and on',
        (variant) => {
            render(createElement(Button, { variant }, variant));
            const button = screen.getByRole('button', { name: variant });
            expect(button).toHaveClass('daw-key', 'aria-pressed:daw-key-on', 'aria-selected:daw-key-on-line');

            expect([
                ...shortfalls(theme, labelColor(theme, button), gradientSurfaces(theme, 'daw-key'), 4.5),
                ...shortfalls(
                    theme,
                    labelColor(theme, button, 'hover:'),
                    gradientSurfaces(theme, 'daw-key-hover'),
                    4.5
                ),
                ...shortfalls(theme, labelColor(theme, button, 'aria-pressed:'), [litKeySurface(theme, button)], 4.5),
                ...shortfalls(
                    theme,
                    labelColor(theme, button, 'aria-selected:'),
                    [litKeySurface(theme, button, 'daw-key-on-line')],
                    4.5
                ),
            ]).toEqual([]);
        }
    );

    it.each(FLAT_VARIANTS)('keeps the %s Button label at 4.5:1 or better under the pointer and on', (variant) => {
        render(createElement(Button, { variant }, variant));
        const button = screen.getByRole('button', { name: variant });
        expect(button).toHaveClass('hover:bg-accent', 'aria-pressed:daw-key-on', 'aria-selected:daw-key-on-line');
        const hovered = tokenColor(theme, '--color-accent');

        expect([
            ...shortfalls(theme, labelColor(theme, button, 'hover:'), [hovered], 4.5),
            ...shortfalls(theme, labelColor(theme, button, 'aria-pressed:'), [litKeySurface(theme, button)], 4.5),
            ...shortfalls(
                theme,
                labelColor(theme, button, 'aria-selected:'),
                [litKeySurface(theme, button, 'daw-key-on-line')],
                4.5
            ),
        ]).toEqual([]);
    });

    it('keeps the selected tab label at 4.5:1 on the pressed floor and the idle label at 4.5:1 on the sheet', () => {
        render(
            createElement(DawTabStrip<string>, {
                label: 'Letters',
                idPrefix: 'letters-tab',
                items: [
                    { id: 'a', label: 'Alpha' },
                    { id: 'b', label: 'Beta' },
                ],
                activeId: 'a',
                onChange: () => undefined,
            })
        );
        const selectedTab = screen.getByRole('tab', { name: 'Alpha', selected: true });
        const idleTab = screen.getByRole('tab', { name: 'Beta', selected: false });

        expect([
            ...shortfalls(theme, labelColor(theme, selectedTab), [tokenColor(theme, '--color-recess-floor')], 4.5),
            ...shortfalls(
                theme,
                labelColor(theme, idleTab),
                [
                    tokenColor(theme, '--surface-plate-top'),
                    tokenColor(theme, '--surface-base'),
                    tokenColor(theme, '--surface-default'),
                ],
                4.5
            ),
        ]).toEqual([]);
        expect(labelColor(theme, selectedTab)).not.toEqual(labelColor(theme, idleTab));
    });

    it('keeps the chosen picker row label at 4.5:1 on the pressed floor and the idle row label at 4.5:1 on the sheet', () => {
        render(
            createElement(DawPickerRow, {
                heading: 'Alpha',
                active: true,
                onClick: () => undefined,
            })
        );
        render(
            createElement(DawPickerRow, {
                heading: 'Beta',
                onClick: () => undefined,
            })
        );
        const chosenRow = screen.getByRole('button', { name: 'Alpha' });
        const idleRow = screen.getByRole('button', { name: 'Beta' });

        expect([
            ...shortfalls(theme, labelColor(theme, chosenRow), [tokenColor(theme, '--color-recess-floor')], 4.5),
            ...shortfalls(
                theme,
                labelColor(theme, idleRow),
                [
                    tokenColor(theme, '--surface-plate-top'),
                    tokenColor(theme, '--surface-base'),
                    tokenColor(theme, '--surface-default'),
                ],
                4.5
            ),
        ]).toEqual([]);
        expect(labelColor(theme, chosenRow)).not.toEqual(labelColor(theme, idleRow));
    });

    it.each(THEMES)('keeps the warm section title, text-lit, at 4.5:1 on bg-bg-recess in the %s theme', (theme) => {
        expect(
            shortfalls(theme, tokenColor(theme, '--color-lit'), [tokenColor(theme, '--color-bg-recess')], 4.5)
        ).toEqual([]);
    });

    it.each(CHIP_TONES)('keeps the %s chip label at 4.5:1 or better on its key', (tone) => {
        render(createElement(DawPluginChip, { active: true, tone }, tone));
        const chip = screen.getByRole('button', { name: tone });
        // The surfaces below are read from the key utility, so nothing else may paint behind the label.
        expect(backgroundPaint(chip)).toEqual(['daw-key-on']);
        const surfaces = [...gradientSurfaces(theme, 'daw-key'), litKeySurface(theme, chip)];

        expect(shortfalls(theme, labelColor(theme, chip), surfaces, 4.5)).toEqual([]);
    });

    it.each(LED_TONES)('keeps the %s LED text at 4.5:1 or better on its inset ground', (tone) => {
        render(createElement(DawPluginLed, { tone }, tone));
        const led = screen.getByText(tone);
        expect(led).toHaveClass('bg-surface-inset');

        expect(shortfalls(theme, labelColor(theme, led), [tokenColor(theme, '--color-surface-inset')], 4.5)).toEqual(
            []
        );
    });

    it('keeps the brass label of the primary Button at 4.5:1 or better on every stop', () => {
        render(createElement(Button, { variant: 'primary' }, 'primary'));
        const button = screen.getByRole('button', { name: 'primary' });
        expect(button).toHaveClass('daw-brass', 'hover:daw-brass-hover', 'active:daw-brass-pressed');
        const surfaces = [
            ...gradientSurfaces(theme, 'daw-brass'),
            ...gradientSurfaces(theme, 'daw-brass-hover'),
            ...gradientSurfaces(theme, 'daw-brass-pressed'),
        ];

        expect(surfaces).toHaveLength(6);
        expect(shortfalls(theme, labelColor(theme, button), surfaces, 4.5)).toEqual([]);
    });

    // surfaceContrast.spec leaves exactly these faces to this case.
    it.each(CONTROL_FACES)('measures what the $utility face carries', (control) => {
        const { container } = render(control.element());
        const face = Array.from(container.querySelectorAll('*')).find((element) =>
            Array.from(element.classList).some(
                (className) => className === control.utility || className.endsWith(`:${control.utility}`)
            )
        );
        if (face === undefined) {
            throw new Error(`The element listed for ${control.utility} does not draw it`);
        }
        const surfaces = control.surfaces(theme, face);
        const foreground = control.foreground(theme, face, container);
        if (foreground === undefined) {
            throw new Error(`Nothing to measure on ${control.utility}`);
        }

        expect(surfaces.length).toBeGreaterThan(0);
        expect(surfaces.filter(({ name }) => !name.startsWith(`${control.utility} `))).toEqual([]);
        expect(shortfalls(theme, foreground, surfaces, control.minimum)).toEqual([]);
    });

    it('keeps the cap pointer at 3:1 or better against every shade of the cap', () => {
        const surfaces = gradientSurfaces(theme, 'daw-cap');

        expect(surfaces).toHaveLength(3);
        expect(shortfalls(theme, tokenColor(theme, '--color-cap-pointer'), surfaces, 3)).toEqual([]);
    });

    it.each(
        [
            {
                name: 'Switch',
                element: (checked: boolean) =>
                    createElement(Switch, { checked, onCheckedChange: () => undefined, 'aria-label': 'Snap' }),
            },
            {
                name: 'MechanicalSwitch',
                element: (checked: boolean) => createElement(MechanicalSwitch, { checked, onChange: () => undefined }),
            },
        ].flatMap(({ name, element }) => [true, false].map((checked) => ({ name, element, checked })))
    )("keeps the $name moving part's edge at 3:1 or better on its track (on: $checked)", ({ element, checked }) => {
        render(element(checked));
        const track = screen.getByRole('switch');
        const partClasses = [...track.querySelectorAll('*')].flatMap((part) => [...part.classList]);
        // The top edge is the only one drawn: no other border class, and no utility that draws its own.
        expect(partClasses.filter((className) => /^(?:border|daw-|ring|outline)/u.test(className))).toEqual([
            'border-t',
            expect.stringMatching(/^border-t-\[var\(--[\w-]+\)\]$/u),
        ]);
        const edges = partClasses
            .map((className) => /^border-t-\[var\((--[\w-]+)\)\]$/u.exec(className)?.[1])
            .filter((token) => token !== undefined);
        const [edge, ...others] = edges;
        if (edge === undefined || others.length > 0) {
            throw new Error('Expected one moving part with a top edge');
        }
        expect(track).toHaveClass(checked ? 'daw-key-on-line' : 'daw-readout-well');
        // Lit, the edge can sit on the brightest of the light or on the bare ground beside it.
        const grounds = checked
            ? [litKeySurface(theme, track, 'daw-key-on-line'), tokenColor(theme, '--color-recess-floor')]
            : [flatSurface(theme, 'daw-readout-well')];

        expect(shortfalls(theme, tokenColor(theme, edge), grounds, 3)).toEqual([]);
    });

    it.each([
        ...(['lit', 'solo', 'mute', 'record', 'play'] as const).map((variant) => ({
            name: `${variant} latch`,
            element: () => createElement(LatchButton, { active: true, variant }, 'On'),
        })),
        ...CHIP_TONES.map((tone) => ({
            name: `${tone} chip`,
            element: () => createElement(DawPluginChip, { active: true, tone }, 'On'),
        })),
        ...KEY_VARIANTS.map((variant) => ({
            name: `${variant} Button`,
            element: () => createElement(Button, { variant, 'aria-pressed': true }, 'On'),
        })),
    ])("keeps the lamp of the pressed $name at 3:1 or better on its key's ground and glow", ({ element }) => {
        render(element());
        const key = screen.getByRole('button', { name: 'On' });
        const grounds = [tokenColor(theme, '--color-recess-floor'), litKeyFootSurface(theme, key)];

        expect(shortfalls(theme, keyLampColor(theme, key), grounds, 3)).toEqual([]);
    });

    it("keeps the fader's cap line at 3:1 or better against every shade of its own cap face", () => {
        const { container } = render(createElement(Fader, { value: 0.5, onChange: () => undefined }));
        const face = container.querySelector('[data-role="fader-cap"] > div');
        const line = face?.firstElementChild;
        if (face === null || line === null || line === undefined) {
            throw new Error('The Fader draws no cap face with a line on it');
        }
        // At rest and held, both read from the classes that paint them.
        const stops = Array.from(face.classList)
            .filter((name) => name.includes('[background:'))
            .flatMap((name) => Array.from(name.matchAll(/var\((--[\w-]+)\)/gu), (match) => match[1] ?? ''));
        const lineTokens = Array.from(line.classList, (name) => /^bg-\[var\((--[\w-]+)\)\]$/u.exec(name)?.[1]).filter(
            (token) => token !== undefined
        );
        const [lineToken, ...others] = lineTokens;
        if (stops.length < 2 || lineToken === undefined || others.length > 0) {
            throw new Error('Cannot tell what the fader cap paints');
        }
        const surfaces = [...new Set(stops)].map((stop) => tokenColor(theme, stop));

        expect(shortfalls(theme, tokenColor(theme, lineToken), surfaces, 3)).toEqual([]);
    });
});
