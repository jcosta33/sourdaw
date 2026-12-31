import { createElement, type ReactElement } from 'react';

import { cleanup, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { DawPickButton } from '#/components/daw/DawPickButton';
import { DawPickerRow } from '#/components/daw/DawPickerRow';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { Fader } from '#/components/daw/Fader';
import { LatchButton } from '#/components/daw/LatchButton';
import { LED } from '#/components/daw/LED';
import { MechanicalSwitch } from '#/components/daw/MechanicalSwitch';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { Switch } from '#/components/ui/switch';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { backgroundPaint } from '../testing/backgroundPaint';
import {
    bulbColors,
    CONTROL_FACES,
    gradientSurfaces,
    keyTextColor,
    lampColor,
    lampGround,
    litKeyRule,
    litKeySurface,
    recordGlyphColors,
    shortfalls,
    textColor,
    tokenColor,
    utilityBody,
    type Painted,
} from '../testing/controlSurfaces';
import { faderCapLine, lyingFaderCapLine } from '../testing/faderCapLine';
import { stylesheetRules } from '../testing/mainStylesheetRules';
import { readStylesheet } from '../testing/readStylesheet';
import { readColour, surfaceBackdrops } from '../testing/surfaceBackdrops';
import { colorDistance, contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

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

const primaryButton = (): ReactElement => createElement(Button, { variant: 'primary' }, 'Play');

/** What draws each control face. */
const CONTROL_ELEMENTS: Record<(typeof CONTROL_FACES)[number]['utility'], () => ReactElement> = {
    'daw-key-on': () => createElement(LatchButton, { active: true }, 'On'),
    'daw-brass': primaryButton,
    'daw-brass-hover': primaryButton,
    'daw-brass-pressed': primaryButton,
    'daw-cap': () => createElement(Slider, { 'aria-label': 'Level', defaultValue: [50] }),
    'daw-knob-cap': () => createElement(RotaryKnob, { value: 50, onChange: () => undefined, label: 'Gain' }),
};

/** The colour the element's label takes under a variant prefix, falling back to its unprefixed one. */
function labelColor(theme: Theme, element: Element, prefix = ''): Painted {
    for (const wanted of [prefix, '']) {
        for (const className of element.classList) {
            // A key label moves a variable by state rather than its text class.
            if (wanted === '' && className === 'text-(--key-text)') {
                return keyTextColor(theme, element, prefix);
            }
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

/** The grounds under a radio that is not chosen, at rest and under the pointer, and the classes that colour it there. */
const IDLE_RADIOS = [
    {
        name: 'ghost Button on the control strip',
        element: () => createElement(Button, { variant: 'ghost', role: 'radio', 'aria-checked': false }, 'PFL'),
        rest: '[&[role=radio]]:',
        hover: '[&[role=radio]]:hover:[--color-choice-idle:var(--color-text-primary)]',
        grounds: (theme: Theme) =>
            surfaceBackdrops(theme, 'daw-control-strip').map((color, end) => ({ name: `strip stop ${end}`, color })),
        hoverGrounds: (theme: Theme) => [tokenColor(theme, '--color-accent')],
    },
    {
        name: 'key Button',
        element: () => createElement(Button, { role: 'radio', 'aria-checked': false }, 'PFL'),
        rest: '[&[role=radio]]:',
        hover: '[&[role=radio]]:hover:[--color-choice-idle:var(--color-text-primary)]',
        grounds: (theme: Theme) => gradientSurfaces(theme, 'daw-key'),
        hoverGrounds: (theme: Theme) => gradientSurfaces(theme, 'daw-key-hover'),
    },
    {
        name: 'chip',
        element: () => createElement(DawPluginChip, { role: 'radio', 'aria-checked': false }, 'PFL'),
        rest: '',
        hover: 'hover:text-text-primary',
        grounds: (theme: Theme) => gradientSurfaces(theme, 'daw-key'),
        hoverGrounds: (theme: Theme) => gradientSurfaces(theme, 'daw-key-hover'),
    },
];

describe('contrastRatio', () => {
    it.each([
        ['#000000', '#ffffff', 21],
        ['#ffffff', '#000000', 21],
        ['#808080', '#808080', 1],
    ])('measures %s against %s as %s:1', (first, second, ratio) => {
        expect(contrastRatio(first, second)).toBeCloseTo(ratio, 10);
    });
});

describe('the lamp and the recess', () => {
    it('leaves a pressed key the flat recess', () => {
        expect(litKeyRule('daw-key-on')).toContain('@apply daw-recess;');
        expect(litKeyRule('daw-key-on')).not.toMatch(/(?<![\w-])background|gradient|--tw-shadow/u);
    });

    it('gives a selected tab the recess, and the choice label in place of a lamp', () => {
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
        expect(tab).not.toHaveClass('shadow-[inset_0_-1.5px_0_var(--color-lit)]');
        expect(tab).not.toHaveClass('daw-lamp');
        expect(tab).not.toHaveClass('daw-key-on');
        expect(tab).not.toHaveClass('daw-key-on-line');
        expect(tab).not.toHaveClass('aria-selected:daw-key-on');
        expect(unselectedTab).not.toHaveClass('daw-recess');
        expect(unselectedTab).not.toHaveClass('text-choice');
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
    ])('gives a $name that is on the bulb, under the slider cap', ({ element }) => {
        render(element());
        const track = screen.getByRole('switch', { checked: true });

        expect(track).toHaveClass('before:daw-bulb', 'daw-recess', 'bg-switch-floor');
        expect(track).not.toHaveClass('daw-key-on');
        // The cap is the slider's, whose line is measured above against every shade of it.
        expect(track.querySelector('.daw-cap')).not.toBeNull();
    });

    it('presses the brass main key in with a shadow of its own, deeper than at rest', () => {
        const depth = (utility: string): number =>
            Number(/--tw-shadow:\s*inset 0 ([\d.]+)px/u.exec(litKeyRule(utility))?.[1]);

        expect(depth('daw-brass-pressed')).toBeGreaterThan(depth('daw-brass'));
        expect(litKeyRule('daw-brass-pressed')).toMatch(/box-shadow:[^;]*var\(--tw-shadow\)/u);
    });

    it('gives a pressed Button the lamp', () => {
        render(createElement(Button, { 'aria-pressed': true }, 'Loop'));
        const button = screen.getByRole('button', { name: 'Loop', pressed: true });

        expect(button).toHaveClass('daw-lamp', 'aria-pressed:daw-key-on');
    });

    it('gives the brass main key no lamp', () => {
        render(createElement(Button, { variant: 'primary', 'aria-pressed': true }, 'Play'));

        expect(screen.getByRole('button', { name: 'Play' }).className).not.toContain('daw-lamp');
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

    it('keeps the chosen label at 4.5:1 or better on the recess floor', () => {
        const key = segment(true);
        expect(key).toHaveClass('bg-choice-fill');

        expect(shortfalls(theme, labelColor(theme, key), [tokenColor(theme, '--color-recess-floor')], 4.5)).toEqual([]);
    });

    it('keeps the chosen label and a pointed-at one at 4.5:1 or better on their fill over every ground', () => {
        const filled = (token: string) => {
            const fill = readColour(theme, `var(${token})`);
            return grounds().map(({ name, color }) => ({
                name: `${token} over ${name}`,
                color: mix(fill.hex, color, fill.alpha),
            }));
        };
        const chosen = labelColor(theme, segment(true));
        cleanup();
        const pointedAt = labelColor(theme, segment(false), 'hover:');

        expect([
            ...shortfalls(theme, chosen, filled('--color-choice-fill'), 4.5),
            ...shortfalls(theme, pointedAt, filled('--color-choice-fill-hover'), 4.5),
        ]).toEqual([]);
    });

    it('keeps an unchosen label at 4.5:1 or better on every ground a slot lies on', () => {
        const key = segment(false);

        expect(shortfalls(theme, labelColor(theme, key), grounds(), 4.5)).toEqual([]);
    });
});

describe.each(THEMES)('armed Record edge in %s', (theme) => {
    it('holds 3:1 against the key face at rest and under the pointer', () => {
        const stylesheet = readStylesheet('src/styles/main.css');
        const rule = /\[data-armed\] \{\s*outline: 1px solid var\((--color-[\w-]+)\);/u.exec(stylesheet)?.[1];
        if (rule === undefined) {
            throw new Error('main.css draws no edge on an armed Record key');
        }
        const faces = [...gradientSurfaces(theme, 'daw-key'), ...gradientSurfaces(theme, 'daw-key-hover')];

        expect(shortfalls(theme, tokenColor(theme, rule), faces, 3)).toEqual([]);
    });
});

/** A choice fill as it is painted over each ground. */
function fillOn(theme: Theme, token: string, grounds: readonly Painted[]): Painted[] {
    const fill = readColour(theme, `var(${token})`);
    return grounds.map((ground) => ({
        name: `${token} on ${ground.name}`,
        color: mix(fill.hex, ground.color, fill.alpha),
    }));
}

/** Where a choice that lies flat is drawn: the sheet, from its lit top to its base, and a popover. */
const choiceGrounds = (theme: Theme): Painted[] => [
    ...gradientSurfaces(theme, 'daw-floating-surface'),
    tokenColor(theme, '--color-popover'),
];

describe.each(THEMES)('flat panel segment contrast in %s', (theme) => {
    const panelSegment = (selected: boolean): HTMLElement => {
        const props = { variant: 'segment', size: 'panel-segment', 'aria-pressed': selected } as const;
        render(createElement(Button, props, 'Beat'));
        return screen.getByRole('button', { name: 'Beat', pressed: selected });
    };

    it('keeps the chosen label at 4.5:1 or better on its fill', () => {
        const key = panelSegment(true);
        expect(key).toHaveClass('bg-choice-fill');
        const faces = fillOn(theme, '--color-choice-fill', choiceGrounds(theme));

        expect(shortfalls(theme, labelColor(theme, key), faces, 4.5)).toEqual([]);
    });

    it('keeps the label under the pointer at 4.5:1 or better on half the fill', () => {
        const key = panelSegment(false);
        expect(key).toHaveClass('hover:bg-choice-fill-hover');
        const faces = fillOn(theme, '--color-choice-fill-hover', choiceGrounds(theme));

        expect(shortfalls(theme, labelColor(theme, key, 'hover:'), faces, 4.5)).toEqual([]);
    });

    it('keeps an unchosen label at 4.5:1 or better on the sheet and the popover', () => {
        expect(shortfalls(theme, labelColor(theme, panelSegment(false)), choiceGrounds(theme), 4.5)).toEqual([]);
    });
});

describe.each(THEMES)('control contrast in %s', (theme) => {
    it.each(KEY_VARIANTS)(
        'keeps the %s Button label at 4.5:1 or better at rest, under the pointer and on',
        (variant) => {
            render(createElement(Button, { variant }, variant));
            const button = screen.getByRole('button', { name: variant });
            expect(button).toHaveClass('daw-key', 'aria-pressed:daw-key-on', 'aria-selected:daw-key-on');

            expect([
                ...shortfalls(theme, labelColor(theme, button), gradientSurfaces(theme, 'daw-key'), 4.5),
                ...shortfalls(
                    theme,
                    labelColor(theme, button, 'hover:'),
                    gradientSurfaces(theme, 'daw-key-hover'),
                    4.5
                ),
                ...shortfalls(theme, labelColor(theme, button, 'aria-pressed:'), [litKeySurface(theme)], 4.5),
                ...shortfalls(theme, labelColor(theme, button, 'aria-selected:'), [litKeySurface(theme)], 4.5),
            ]).toEqual([]);
        }
    );

    it.each(FLAT_VARIANTS)('keeps the %s Button label at 4.5:1 or better under the pointer and on', (variant) => {
        render(createElement(Button, { variant }, variant));
        const button = screen.getByRole('button', { name: variant });
        expect(button).toHaveClass('hover:bg-accent', 'aria-pressed:daw-key-on', 'aria-selected:daw-key-on');
        const hovered = tokenColor(theme, '--color-accent');

        expect([
            ...shortfalls(theme, labelColor(theme, button, 'hover:'), [hovered], 4.5),
            ...shortfalls(theme, labelColor(theme, button, 'aria-pressed:'), [litKeySurface(theme)], 4.5),
            ...shortfalls(theme, labelColor(theme, button, 'aria-selected:'), [litKeySurface(theme)], 4.5),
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

    it('keeps the title size tab labels at 4.5:1 on the pressed floor and on the sheet', () => {
        render(
            createElement(DawTabStrip<string>, {
                label: 'Letters',
                idPrefix: 'letters-tab',
                size: 'title',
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
    });

    it('keeps a pick field value at 4.5:1 and its chevron at 3:1 on the pressed floor', () => {
        render(createElement(DawPickButton, null, 'Sub bass'));
        const field = screen.getByRole('button', { name: 'Sub bass' });
        const chevron = field.querySelector('svg');
        if (chevron === null) {
            throw new TypeError('The pick field draws no chevron');
        }
        const floor = [tokenColor(theme, '--color-recess-floor')];

        expect([
            ...shortfalls(theme, labelColor(theme, field), floor, 4.5),
            ...shortfalls(theme, labelColor(theme, chevron), floor, 3),
        ]).toEqual([]);
    });

    it('keeps the chosen picker row label at 4.5:1 on its fill and the idle row label at 4.5:1 on the sheet', () => {
        render(
            createElement(DawPickerRow, {
                selection: 'pick-one',
                heading: 'Alpha',
                active: true,
                onClick: () => undefined,
            })
        );
        render(
            createElement(DawPickerRow, {
                selection: 'pick-one',
                heading: 'Beta',
                onClick: () => undefined,
            })
        );
        const chosenRow = screen.getByRole('button', { name: 'Alpha' });
        const idleRow = screen.getByRole('button', { name: 'Beta' });
        expect(chosenRow).toHaveClass('bg-choice-fill');

        expect([
            ...shortfalls(
                theme,
                labelColor(theme, chosenRow),
                fillOn(theme, '--color-choice-fill', choiceGrounds(theme)),
                4.5
            ),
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

    it.each(IDLE_RADIOS)('keeps the idle label of a radio $name at 4.5:1 or better at rest and hovered', (radio) => {
        render(radio.element());
        const key = screen.getByRole('radio', { name: 'PFL', checked: false });
        const resting = labelColor(theme, key, radio.rest);
        // Without the class that answers the pointer, the label keeps its resting colour.
        const hovered = key.classList.contains(radio.hover) ? tokenColor(theme, '--color-text-primary') : resting;

        expect([
            ...shortfalls(theme, resting, radio.grounds(theme), 4.5),
            ...shortfalls(theme, hovered, radio.hoverGrounds(theme), 4.5),
        ]).toEqual([]);
        expect(hovered.name).toBe('--color-text-primary');
    });

    it.each(CHIP_TONES)('keeps the %s chip label at 4.5:1 or better on its key', (tone) => {
        render(createElement(DawPluginChip, { active: true, tone }, tone));
        const chip = screen.getByRole('button', { name: tone });
        // The surfaces below are read from the key utility, so nothing else may paint behind the label.
        expect(backgroundPaint(chip)).toEqual(
            tone === 'neutral' ? ['daw-lamp', 'daw-key-on'] : ['daw-lamp', 'daw-key-on', 'daw-lamp-tone']
        );
        const surfaces = [...gradientSurfaces(theme, 'daw-key'), litKeySurface(theme)];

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

        // Three faces, each at its two stops bare and at the label's two ends under the light and the dark stripe.
        expect(surfaces).toHaveLength(18);
        expect(shortfalls(theme, labelColor(theme, button), surfaces, 4.5)).toEqual([]);
    });

    // surfaceContrast.spec leaves exactly these faces to this case.
    it.each(CONTROL_FACES)('measures what the $utility face carries', (control) => {
        const { container } = render(CONTROL_ELEMENTS[control.utility]());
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

    it("keeps the slider cap's line at 3:1 or better against every shade of the cap", () => {
        const surfaces = gradientSurfaces(theme, 'daw-cap');

        expect(surfaces).toHaveLength(5);
        expect(shortfalls(theme, tokenColor(theme, '--color-slider-cap-line'), surfaces, 3)).toEqual([]);
    });

    // Dark reads the bulb itself against the floor; light reads its dark socket, and the bulb inside that.
    it('keeps the lit switch bulb at 3:1 or better on what lies round it', () => {
        const floor = tokenColor(theme, '--color-switch-floor');
        const { bulb, socket } = bulbColors(theme);

        let failures: string[];
        if (theme === 'dark') {
            failures = shortfalls(theme, bulb, [floor], 3);
        } else {
            failures = [...shortfalls(theme, socket, [floor], 3), ...shortfalls(theme, bulb, [socket], 3)];
        }

        expect(failures).toEqual([]);
    });

    // A mute, solo, record or play latch has no lamp: LatchButton.contrast measures the labels that say it.
    it.each([
        { name: 'lit latch', element: () => createElement(LatchButton, { active: true }, 'On') },
        ...CHIP_TONES.map((tone) => ({
            name: `${tone} chip`,
            element: () => createElement(DawPluginChip, { active: true, tone }, 'On'),
        })),
        ...KEY_VARIANTS.map((variant) => ({
            name: `${variant} Button`,
            element: () => createElement(Button, { variant, 'aria-pressed': true }, 'On'),
        })),
    ])('keeps the lamp of the pressed $name at 3:1 or better on what lies round it', ({ element }) => {
        render(element());
        const key = screen.getByRole('button', { name: 'On' });

        const lamp = lampColor(theme, key);

        expect(shortfalls(theme, lamp, [lampGround(theme, key)], 3)).toEqual([]);
        // Lit must not read as the unlit dot.
        expect(colorDistance(lamp.color, readThemeToken(theme, '--color-lamp-off'))).toBeGreaterThanOrEqual(12);
    });

    it.each([
        {
            name: 'lit latch',
            element: () => createElement(LatchButton, { active: true, size: 'icon-sm' }, 'On'),
        },
        ...(['default', 'destructive', 'ghost'] as const).map((variant) => ({
            name: `${variant} Button`,
            element: () => createElement(Button, { variant, size: 'icon-sm', 'aria-pressed': true }, 'On'),
        })),
        ...CHIP_TONES.filter((tone) => tone !== 'neutral').map((tone) => {
            const light = tone === 'danger' ? '--color-state-danger' : `--color-accent-${tone}`;
            const className = `daw-lamp-tone [--key-light:var(${light})]`;
            const props = { size: 'icon-sm', 'aria-pressed': true, className } as const;
            return { name: `${tone} toned Button`, element: () => createElement(Button, props, 'On') };
        }),
    ])('keeps the lit icon of the pressed $name at 3:1 or better on its key', ({ element }) => {
        render(element());
        const key = screen.getByRole('button', { name: 'On' });
        // Every case is one that lights its icon, not the dot.
        expect(key.className).toContain('daw-lamp-icon');

        expect(shortfalls(theme, lampColor(theme, key), [litKeySurface(theme)], 3)).toEqual([]);
    });

    it('keeps the lit icon of a neutral key at least 8 apart in OKLab from the icon at rest', () => {
        const lit = readThemeToken(theme, '--color-lamp-icon');

        expect(colorDistance(lit, readThemeToken(theme, '--color-text-secondary'))).toBeGreaterThanOrEqual(8);
    });

    it('gives the dark icon tone the colour of the lamp', () => {
        expect(readThemeToken('dark', '--color-lamp-icon')).toBe(readThemeToken('dark', '--color-lamp'));
    });

    // The unavailable colour and a key's tone both arrive through `--lamp`, which the icon rule must leave to them.
    it('takes the unavailable colour on the icon of a latch that cannot be used, and stays pressed in', () => {
        render(createElement(LatchButton, { active: true, size: 'icon-sm', disabled: true }, 'On'));
        const key = screen.getByRole('button', { name: 'On' });

        expect(key).toHaveClass('daw-key-on', 'daw-lamp-icon', 'disabled:unavailable-lamp');
        expect(utilityBody('unavailable-lamp')).toContain('--lamp: var(--color-label-unavailable);');
        expect(utilityBody('daw-lamp-icon')).not.toMatch(/(?<![\w-])--lamp:/u);
        const unavailable = tokenColor(theme, '--color-label-unavailable');
        const short = shortfalls(theme, unavailable, [litKeySurface(theme)], 3);

        expect(short).toEqual([]);
    });

    // A disabled small key has no dot and no tone left, so its ground alone says whether it is on.
    it.each(['default', 'destructive', 'ghost'] as const)(
        'keeps a disabled %s icon key pressed in only while it is on',
        (variant) => {
            const pressedIn = stylesheetRules().filter(
                ({ selector, declarations }) =>
                    selector.includes(':disabled') &&
                    declarations.some(({ value }) => value === 'var(--color-recess-floor)')
            );
            const stays = (pressed: boolean): boolean => {
                const props = { variant, size: 'icon-sm', 'aria-pressed': pressed, disabled: true } as const;
                render(createElement(Button, props, 'On'));
                const key = screen.getByRole('button', { name: 'On' });
                const matched = pressedIn.some(({ selector }) => key.matches(selector));
                cleanup();
                return matched;
            };

            expect(pressedIn).toHaveLength(1);
            expect([stays(true), stays(false)]).toEqual([true, false]);
        }
    );

    it.each(['default'] as const)(
        'keeps the quiet label of a %s Button at 4.5:1 or better on its key at rest and under the pointer',
        (variant) => {
            render(createElement(Button, { variant }, variant));
            const label = labelColor(theme, screen.getByRole('button', { name: variant }));
            expect(label.name).toBe('--color-text-secondary');

            const surfaces = [...gradientSurfaces(theme, 'daw-key'), ...gradientSurfaces(theme, 'daw-key-hover')];
            expect(shortfalls(theme, label, surfaces, 4.5)).toEqual([]);
        }
    );

    it.each(['default'] as const)(
        'gives a %s Button the quiet label at rest and the bright one under the pointer, held and on',
        (variant) => {
            render(createElement(Button, { variant }, variant));
            const button = screen.getByRole('button', { name: variant });
            const states = ['', 'hover:', 'active:', 'aria-pressed:', 'aria-checked:', 'aria-selected:'];

            expect(states.map((state) => labelColor(theme, button, state).name)).toEqual([
                '--color-text-secondary',
                ...Array.from({ length: 5 }, () => '--color-text-primary'),
            ]);
        }
    );

    it.each(['default'] as const)("keeps a caller's own label colour on a %s Button in every state", (variant) => {
        render(createElement(Button, { variant, className: 'text-[var(--color-accent-lavender)]' }, variant));
        const button = screen.getByRole('button', { name: variant });
        const states = ['', 'hover:', 'active:', 'aria-pressed:', 'aria-checked:', 'aria-selected:'];

        expect(states.map((state) => labelColor(theme, button, state).name)).toEqual(
            states.map(() => '--color-accent-lavender')
        );
        // No state rule of the key sets a text colour over the caller's.
        expect(button.className).not.toMatch(/(?:hover|active|aria-[a-z]+):!?text-/u);
    });

    // Record says it with a circle that fills, not with a lamp, on the large keys.
    it('keeps the filled record red at 3:1 or better on the pressed floor', () => {
        const floor = tokenColor(theme, '--color-recess-floor');

        expect(shortfalls(theme, tokenColor(theme, '--color-state-record'), [floor], 3)).toEqual([]);
    });

    it("keeps the transport's Record circle readable at rest and recording", () => {
        const floor = [tokenColor(theme, '--color-recess-floor')];
        const raised = gradientSurfaces(theme, 'daw-key');
        const { outline, rest, recording } = recordGlyphColors(theme);
        // The outline draws the circle and holds 3:1. Two of the mockup's fills fall just short of it, light's
        // recording red at 2.99:1 and dark's resting red at 2.89:1; they are held there.
        const recordingFloor = theme === 'light' ? 2.95 : 3;
        const restFloor = theme === 'dark' ? 2.85 : 3;

        expect([
            ...shortfalls(theme, recording, floor, recordingFloor),
            ...shortfalls(theme, rest, raised, restFloor),
            ...shortfalls(theme, outline, floor, 3),
            ...shortfalls(theme, outline, raised, 3),
        ]).toEqual([]);
    });

    it.each(CHIP_TONES)("keeps the %s fader's cap line at 3:1 or better on the shades it lies on", (tone) => {
        const { container } = render(createElement(Fader, { value: 0.5, onChange: () => undefined, tone }));
        const face = container.querySelector('[data-role="fader-cap"] > div');
        if (face === null) {
            throw new Error('The Fader draws no cap face');
        }
        const { line, surfaces } = faderCapLine(theme, face);

        expect(shortfalls(theme, line, surfaces, 3)).toEqual([]);
    });

    it("keeps the lying fader cap's line at 3:1 or better against the cap's middle", () => {
        const { container } = render(createElement(Slider, { look: 'fader', value: [50], 'aria-label': 'Level' }));
        const face = container.querySelector('[data-slot="slider-thumb"] > span');
        if (face === null) {
            throw new Error('The Slider draws no lying cap');
        }
        const { line, surfaces } = lyingFaderCapLine(theme, face);

        expect(shortfalls(theme, line, surfaces, 3)).toEqual([]);
    });

    it("keeps a disabled lying fader's line at 2:1 or better against the cap's middle", () => {
        const { container } = render(
            createElement(Slider, { look: 'fader', disabled: true, value: [50], 'aria-label': 'Level' })
        );
        const face = container.querySelector('[data-slot="slider-thumb"] > span');
        if (face === null) {
            throw new Error('The Slider draws no lying cap');
        }
        const token = /\[--fader-line:var\((--[\w-]+)\)\]/u.exec(face.getAttribute('class') ?? '')?.[1];
        if (token === undefined) {
            throw new Error('A disabled lying cap sets no line of its own');
        }
        const veil = /\[--fader-veil:color-mix\(in_srgb,var\((--[\w-]+)\)_(\d+)%,transparent\)\]/u.exec(
            face.getAttribute('class') ?? ''
        );
        const [, veilToken, veilShare] = veil ?? [];
        if (veilToken === undefined || veilShare === undefined) {
            throw new Error('A disabled lying cap draws no veil');
        }
        const ground = readThemeToken(theme, veilToken);
        const { surfaces } = lyingFaderCapLine(theme, face);
        const veiled = surfaces.map(({ name, color }) => ({
            name,
            color: mix(ground, color, Number(veilShare) / 100),
        }));

        expect(shortfalls(theme, tokenColor(theme, token), veiled, 2)).toEqual([]);
    });
});

/** Where a list row lies: a panel, a popover or dialog sheet, or a raised header. */
const rowGrounds = (theme: Theme): Painted[] => [
    ...gradientSurfaces(theme, 'daw-panel-surface'),
    ...gradientSurfaces(theme, 'daw-floating-surface'),
    tokenColor(theme, '--surface-raised'),
];

// The accent highlight is not one of the unavailable colour's grounds: in dark it falls short of 3:1 there.
describe.each(THEMES)('unavailable label contrast in %s', (theme) => {
    it('is quieter than the idle choice and still 3:1 on the grounds of segments, menus and raised keys', () => {
        const unavailable = tokenColor(theme, '--color-label-unavailable');
        const idle = tokenColor(theme, '--color-choice-idle');
        const grounds = [
            ...rowGrounds(theme),
            tokenColor(theme, '--color-popover'),
            ...gradientSurfaces(theme, 'daw-key'),
            ...gradientSurfaces(theme, 'daw-key-hover'),
        ];
        const asLoud = grounds.filter(
            ({ color }) => contrastRatio(unavailable.color, color) >= contrastRatio(idle.color, color)
        );

        expect(asLoud).toEqual([]);
        expect(shortfalls(theme, unavailable, grounds, 3)).toEqual([]);
    });

    it('keeps what stays readable in an unavailable menu entry at 4.5:1 or better on the menu', () => {
        expect(READABLE_WHEN_UNAVAILABLE_CLASS_NAME.split(' ')).toContain('text-text-secondary!');
        const readable = tokenColor(theme, '--color-text-secondary');

        expect(shortfalls(theme, readable, choiceGrounds(theme), 4.5)).toEqual([]);
    });
});

describe.each(THEMES)('list row lamp contrast in %s', (theme) => {
    // Dark reads the lamp itself against the row; light reads its dark socket, and the lamp inside that.
    it.each(['mint', 'amber', 'red', 'cyan'] as const)('keeps the lit %s row lamp at 3:1 or better', (variant) => {
        const { container } = render(createElement(LED, { on: true, variant, size: 'xs' }));
        const element = container.firstElementChild;
        if (element === null) {
            throw new Error('LED draws nothing');
        }
        const lamp = lampColor(theme, element);
        const socket = theme === 'dark' ? lamp : tokenColor(theme, '--color-lamp-seat');
        const failures = shortfalls(theme, socket, rowGrounds(theme), 3);
        if (theme === 'light') {
            failures.push(...shortfalls(theme, lamp, [socket], 3));
        }

        expect(failures).toEqual([]);
    });
});

/** The token each bar fill paints where no group sets a part colour. */
const BAR_FILL_TOKENS: Record<string, string | undefined> = {
    'bg-(--part-color,var(--color-control-fill-patina))': '--color-control-fill-patina',
    'bg-choice-idle': '--color-choice-idle',
};

describe.each(THEMES)('list row level bar contrast in %s', (theme) => {
    // The row's ground, not the slot, is what both fills are held to: light's slot is a mid tone near the fills.
    it.each([
        { name: 'on', off: false },
        { name: 'off', off: true },
    ])('keeps the fill of a bar that is $name at 3:1 or better on the row', ({ off }) => {
        const { container } = render(createElement(Slider, { look: 'bar', off, value: [50], 'aria-label': 'Send' }));
        const fill = container.querySelector('[data-slot="slider-range"]');
        if (fill === null) {
            throw new Error('The Slider draws no fill');
        }
        const name = Array.from(fill.classList).find((className) => className.startsWith('bg-'));
        const token = BAR_FILL_TOKENS[name ?? ''];
        if (token === undefined) {
            throw new Error(`No fill among: ${fill.className}`);
        }
        const color = tokenColor(theme, token);

        expect(shortfalls(theme, color, rowGrounds(theme), 3)).toEqual([]);
    });
});
