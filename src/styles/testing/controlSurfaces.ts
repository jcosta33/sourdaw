/**
 * The colours the control utilities in `main.css` paint, read from the shipped rules, for specs that
 * measure text and pointers against them in both themes.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { createElement, type ReactElement } from 'react';

import { LatchButton } from '#/components/daw/LatchButton';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';

import { readColour, surfaceBackdrops } from './surfaceBackdrops';
import { contrastRatio, darkDeclarations, lightDeclarations, mix, readThemeToken, type Theme } from './themeTokens';

function readStylesheet(name: string): string {
    return readFileSync(resolve(process.cwd(), 'src/styles', name), 'utf8').replaceAll(/\/\*[\s\S]*?\*\//gu, '');
}

const mainStylesheet = readStylesheet('main.css');

const KEY_DECLARATION = /(?<![\w-])--key-(?:label-tone|light-strength|light)\s*:/u;

// The helpers read the tone and the strength from the two theme blocks of `tokens.css`, and the light
// from the element's class. A declaration anywhere else would change what is painted unread.
const tokensOutsideThemes = readStylesheet('tokens.css')
    .replace(/^@theme\s*\{[^}]*\}/mu, '')
    .replace(/^:root\.light\s*\{[^}]*\}/mu, '');
if (KEY_DECLARATION.test(mainStylesheet) || KEY_DECLARATION.test(tokensOutsideThemes)) {
    throw new Error('A rule declares a --key-* value where these helpers do not read it');
}
if (darkDeclarations.has('--key-light') || lightDeclarations.has('--key-light')) {
    throw new Error('A theme declares --key-light, which these helpers read from the element alone');
}

/** A colour as it is painted, named for the failure message. */
export type Painted = { readonly name: string; readonly color: string };

export type Surface = Painted;

export function tokenColor(theme: Theme, token: string): Painted {
    return { name: token, color: readThemeToken(theme, token) };
}

function utilityBody(utility: string): string {
    const body = new RegExp(`@utility ${utility} \\{([\\s\\S]*?)\\n\\}`, 'u').exec(mainStylesheet)?.[1];
    if (body === undefined) {
        throw new Error(`main.css has no utility named ${utility}`);
    }
    return body;
}

/** One stop of a gradient: a token, and the share of white mixed into it. */
type Stop = { readonly token: string; readonly white: number };

// A token on its own or lifted toward white, with an optional position.
const TOKEN_STOP =
    /^(?:var\((--[\w-]+)\)|color-mix\(\s*in srgb,\s*var\((--[\w-]+)\),\s*white (\d+)%\s*\))(?:\s+[\d.]+%)?$/u;

/** The stops the utility's plain (not repeating) vertical gradient runs through. */
function gradientStops(utility: string): Stop[] {
    const body = /(?<!repeating-)linear-gradient\(\s*180deg,((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/u.exec(
        utilityBody(utility)
    )?.[1];
    if (body === undefined) {
        throw new Error(`${utility} has no vertical gradient`);
    }
    const stops = body.split(/,(?![^()]*(?:\([^()]*\)[^()]*)*\))/u).map((part) => {
        const [, plain, mixed, white] = TOKEN_STOP.exec(part.trim()) ?? [];
        const token = plain ?? mixed;
        if (token === undefined) {
            throw new Error(`${utility} has a stop that is not a colour token: ${part.trim()}`);
        }
        return { token, white: Number(white ?? 0) / 100 };
    });
    if (stops.length < 2) {
        throw new Error(`${utility} has fewer than two readable colour stops`);
    }
    return stops;
}

/**
 * A lit key rule as it paints: where it applies `daw-key-light`, the lamp and glow it lists by name are
 * written out from that utility. A layer it does not list, or lists without applying it, stays unread.
 */
export function litKeyRule(utility: string): string {
    const body = utilityBody(utility);
    if (!body.includes('@apply daw-key-light;')) {
        return body;
    }
    const layers = utilityBody('daw-key-light');
    return body.replaceAll(/var\((--key-(?:lamp|glow))\)/gu, (_reference, name: string) => {
        const layer = new RegExp(`${name}:\\s*([^;]+);`, 'u').exec(layers)?.[1];
        if (layer === undefined) {
            throw new Error(`daw-key-light does not define ${name}`);
        }
        return layer;
    });
}

// A shading gradient over one ground colour, which a caller's `bg-*` class replaces.
const SHADED_GROUND = /background:\s*linear-gradient\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\),\s*var\(--[\w-]+\);/u;

/** The one ground colour of a utility whose background is a single token. */
export function flatSurface(theme: Theme, utility: string): Surface {
    const token = /background:\s*var\((--[\w-]+)\);/u.exec(utilityBody(utility))?.[1];
    if (token === undefined) {
        throw new Error(`${utility} has no single ground colour`);
    }
    return { name: `${utility} ${token}`, color: readThemeToken(theme, token) };
}

export function gradientSurfaces(theme: Theme, utility: string): Surface[] {
    if (SHADED_GROUND.test(utilityBody(utility))) {
        const [top, bottom] = surfaceBackdrops(theme, utility);
        if (top === undefined || bottom === undefined) {
            throw new Error(`${utility} has no composited top and bottom`);
        }
        return [
            { name: `${utility} top`, color: top },
            { name: `${utility} bottom`, color: bottom },
        ];
    }
    return gradientStops(utility).map(({ token, white }) => ({
        name: white === 0 ? `${utility} ${token}` : `${utility} ${token} with ${white * 100}% white`,
        color: mix('#ffffff', readThemeToken(theme, token), white),
    }));
}

/**
 * The value of the element's one `[property:value]` class. Any other class that sets the property,
 * such as a variant-prefixed one, could change what is painted unread, so it throws.
 */
function ownValue(element: Element, property: string): string | undefined {
    const setting = Array.from(element.classList).filter((className) => className.includes(`${property}:`));
    const [className] = setting;
    if (className === undefined) {
        return undefined;
    }
    if (setting.length > 1 || !className.startsWith(`[${property}:`) || !className.endsWith(']')) {
        throw new Error(`Cannot tell what ${setting.join(' ')} paints`);
    }
    return className.slice(property.length + 2, -1);
}

const KEY_LABEL_DECLARATION = /--color-key-label:\s*([^;]+);/u;

/** The light a key has with no `--key-light` of its own, as both rules that paint it name it. */
function fallbackLight(): string {
    const rules = [
        KEY_LABEL_DECLARATION.exec(mainStylesheet)?.[1] ?? '',
        litKeyRule('daw-key-on'),
        litKeyRule('daw-key-on-line'),
    ];
    const named = rules.map((rule) =>
        Array.from(rule.matchAll(/var\(--key-light,\s*var\((--[\w-]+)\)\)/gu), (match) => match[1] ?? '')
    );
    const [token, ...others] = new Set(named.flat());
    if (named.some((tokens) => tokens.length === 0) || token === undefined || others.length > 0) {
        throw new Error('--color-key-label and the lit key rules do not agree on one fallback light');
    }
    return token;
}

/** The light a key is given by its `--key-light` class; the rules' own fallback otherwise. */
export function keyLightToken(element: Element): string {
    const own = ownValue(element, '--key-light');
    if (own === undefined) {
        return fallbackLight();
    }
    const token = /^var\((--[\w-]+)\)$/u.exec(own)?.[1];
    if (token === undefined) {
        throw new Error(`--key-light is not a token: ${own}`);
    }
    return token;
}

/** A themed percentage token: the element's own override of it where it has one, else the theme's. */
function themedShare(theme: Theme, element: Element, token: string): number {
    const own = ownValue(element, token);
    const share = /^(\d+(?:\.\d+)?)%$/u.exec(own ?? readThemeToken(theme, token))?.[1];
    if (share === undefined) {
        throw new Error(`${token} is not a percentage`);
    }
    return Number(share) / 100;
}

/** The rules that paint a key that is on: with the short lamp, or with the line across its foot. */
export type LitKeyUtility = 'daw-key-on' | 'daw-key-on-line' | 'daw-segment-on';

/** The face of a selected segment: its own ground, bare and under the whole strength of its light. */
export function segmentSurfaces(theme: Theme, key: Element): Surface[] {
    const ground = /transparent 75%\s*\),\s*var\((--[\w-]+)\);/u.exec(litKeyRule('daw-segment-on'))?.[1];
    if (ground === undefined) {
        throw new Error('daw-segment-on does not end its background with a colour token');
    }
    return [tokenColor(theme, ground), litKeySurface(theme, key, 'daw-segment-on')];
}

/** The lamp on a pressed key, read from the top layer of the shipped `daw-key-on` rule. */
export function keyLampColor(theme: Theme, key: Element): Painted {
    const lamp =
        /background:\s*linear-gradient\(\s*90deg,\s*transparent,\s*var\(--key-light,\s*var\(--[\w-]+\)\)\s+1px calc\(100% - 1px\),\s*transparent\s*\)\s*center\s+bottom\s*\/\s*10px 2px no-repeat,/u;
    if (!lamp.test(litKeyRule('daw-key-on'))) {
        throw new Error('daw-key-on has no readable lamp as its top layer');
    }
    const light = keyLightToken(key);
    return { name: `lamp ${light}`, color: readThemeToken(theme, light) };
}

/**
 * The ground of a pressed key where its lamp sits, at the bottom centre. The glow is centred below the
 * key, so the key itself never shows its whole strength: it has faded this far by the bottom edge.
 */
export function litKeyFootSurface(theme: Theme, key: Element): Surface {
    const body = litKeyRule('daw-key-on');
    const glow =
        /radial-gradient\(\s*ellipse \d+% (\d+)% at 50% (\d+)%,\s*color-mix\(\s*in srgb,\s*var\(--key-light,\s*var\(--[\w-]+\)\)\s*var\((--[\w-]+)\),\s*transparent\),\s*transparent (\d+)%\s*\),\s*var\((--[\w-]+)\);/u.exec(
            body
        );
    const [, height, centre, strength, end, ground] = glow ?? [];
    if (
        height === undefined ||
        centre === undefined ||
        strength === undefined ||
        end === undefined ||
        ground === undefined
    ) {
        throw new Error('daw-key-on has no readable glow over its ground');
    }
    // How far along the glow's radius the bottom edge lies, then the strength left there.
    const reached = (Number(centre) - 100) / Number(height) / (Number(end) / 100);
    const light = keyLightToken(key);
    const share = themedShare(theme, key, strength) * (1 - reached);
    return {
        name: `daw-key-on foot ${ground} under ${light} at ${(share * 100).toFixed(1)}%`,
        color: mix(readThemeToken(theme, light), readThemeToken(theme, ground), share),
    };
}

/** A key that is on, at the brightest the light under it can be: its whole strength over the pressed ground. */
export function litKeySurface(theme: Theme, key: Element, utility: LitKeyUtility = 'daw-key-on'): Surface {
    const light = keyLightToken(key);
    const body = litKeyRule(utility);
    const strength = /var\((--[\w-]+)\),\s*transparent\)/u.exec(body)?.[1];
    const ground = /transparent 75%\s*\),\s*var\((--[\w-]+)\)/u.exec(body)?.[1];
    if (strength === undefined || ground === undefined) {
        throw new Error(`${utility} has no readable light and ground`);
    }
    return {
        name: `${utility} ${ground} under ${light}`,
        color: mix(readThemeToken(theme, light), readThemeToken(theme, ground), themedShare(theme, key, strength)),
    };
}

/** `text-key-label` as the shipped rule mixes it on the given key. */
function keyLabelColor(theme: Theme, key: Element): Painted {
    const rule =
        /--color-key-label:\s*color-mix\(\s*in srgb,\s*var\(--key-light,\s*var\(--[\w-]+\)\)\s*var\((--[\w-]+)\),\s*var\((--[\w-]+)\)\s*\)/u.exec(
            mainStylesheet
        );
    const [, toneToken, baseToken] = rule ?? [];
    if (toneToken === undefined || baseToken === undefined) {
        throw new Error('main.css has no readable --color-key-label mix');
    }
    const light = keyLightToken(key);
    const tone = themedShare(theme, key, toneToken);
    return {
        name: `text-key-label (${light} at ${tone * 100}%)`,
        color: mix(readThemeToken(theme, light), readThemeToken(theme, baseToken), tone),
    };
}

// Alignment, wrapping, overflow and Tailwind's own sizes; the theme's sizes are its `--text-*` tokens.
const TEXT_KEYWORDS =
    /^(?:left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|xs|sm|base|lg|\d?xl)$/u;

function isTextButNotColour(value: string): boolean {
    return (
        TEXT_KEYWORDS.test(value) || darkDeclarations.has(`--text-${value}`) || /^\[[\d.]+(?:px|rem|em)\]$/u.test(value)
    );
}

/**
 * The colour a text class paints on an element of the key `key`, or `undefined` for a text class that
 * is not a colour.
 */
export function textColor(theme: Theme, className: string, key: Element): Painted | undefined {
    if (className === 'text-key-label') {
        return keyLabelColor(theme, key);
    }
    const value = /^!?text-(.+?)!?$/u.exec(className)?.[1];
    if (value === undefined || isTextButNotColour(value)) {
        return undefined;
    }
    const arbitrary = /^text-\[var\((--[\w-]+)\)\]$/u.exec(className)?.[1];
    if (arbitrary !== undefined) {
        return tokenColor(theme, arbitrary);
    }
    // A colour class that cannot be resolved must not read as no colour: the resting one would be measured.
    if (!/^text-[a-z][a-z-]*$/u.test(className)) {
        throw new Error(`Cannot tell what ${className} paints`);
    }
    return tokenColor(theme, `--color-${value}`);
}

/** Every surface on which `foreground` falls short of `minimum`, named with its measured ratio. */
export function shortfalls(theme: Theme, foreground: Painted, surfaces: readonly Surface[], minimum: number): string[] {
    return surfaces
        .map((surface) => ({ surface, ratio: contrastRatio(foreground.color, surface.color) }))
        .filter(({ ratio }) => ratio < minimum)
        .map(({ surface, ratio }) => `${theme}: ${foreground.name} on ${surface.name} is ${ratio.toFixed(2)}:1`);
}

// The one shade drawn over a conic cap: a token at its heaviest at the top, gone by 72% of the radius.
const CAP_SHADE =
    /radial-gradient\(\s*ellipse 90% 80% at 50% 8%,\s*color-mix\(\s*in srgb,\s*var\((--[\w-]+)\)\s+(\d+)%,\s*transparent\s*\),\s*transparent 72%\s*\)/u;

/**
 * The tokens of the utility's conic gradient, which a knob cap turns around its centre, bare and under
 * the radial shade at its heaviest. Any other layer would change what is painted unread, so it throws.
 */
export function conicSurfaces(theme: Theme, utility: string): Surface[] {
    const body = utilityBody(utility);
    const stops = /conic-gradient\(((?:[^()]|\([^()]*\))*)\)/u.exec(body)?.[1] ?? '';
    const tokens = new Set(Array.from(stops.matchAll(/var\((--[\w-]+)\)/gu), (match) => match[1] ?? ''));
    if (tokens.size < 2) {
        throw new Error(`${utility} has fewer than two readable conic colour stops`);
    }
    const [, shadeToken, percent] = CAP_SHADE.exec(body) ?? [];
    if (shadeToken === undefined || percent === undefined || body.match(/-gradient\(/gu)?.length !== 2) {
        throw new Error(`${utility} is not its conic gradient under the one known radial shade`);
    }
    const shade = readColour(theme, `var(${shadeToken})`);
    return Array.from(tokens).flatMap((token) => {
        const bare = readThemeToken(theme, token);
        return [
            { name: `${utility} ${token}`, color: bare },
            {
                name: `${utility} ${token} under ${shadeToken}`,
                color: mix(shade.hex, bare, (shade.alpha * Number(percent)) / 100),
            },
        ];
    });
}

/** The colour of the pointer line, which a face draws itself or on a pseudo element. */
function pointerColor(theme: Theme, container: HTMLElement): Painted | undefined {
    const classes = Array.from(container.querySelectorAll('*'), (element) => Array.from(element.classList)).flat();
    const name = classes.map((className) => /^(?:after:)?bg-(cap-pointer)$/u.exec(className)?.[1]).find(Boolean);
    return name === undefined ? undefined : tokenColor(theme, `--color-${name}`);
}

/** The colour of a key's label: the first text colour on the face, or on the span inside it. */
function faceLabelColor(theme: Theme, face: Element): Painted | undefined {
    const classes = [face, ...face.querySelectorAll('span')].flatMap((element) => Array.from(element.classList));
    return classes.map((className) => textColor(theme, className, face)).find((painted) => painted !== undefined);
}

/**
 * A surface utility that is a control face: it carries one known label or pointer, not every text
 * level. Each entry says what is measured on it, so that a face cannot be listed without being measured.
 */
export type ControlFace = {
    readonly utility: string;
    readonly element: () => ReactElement;
    readonly surfaces: (theme: Theme, face: Element) => Surface[];
    readonly foreground: (theme: Theme, face: Element, container: HTMLElement) => Painted | undefined;
    readonly minimum: 3 | 4.5;
};

const primaryButton = (): ReactElement => createElement(Button, { variant: 'primary' }, 'Play');

export const CONTROL_FACES: readonly ControlFace[] = [
    {
        utility: 'daw-key-on',
        element: () => createElement(LatchButton, { active: true }, 'On'),
        surfaces: (theme, face) => [litKeySurface(theme, face)],
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-key-on-line',
        element: () => createElement(Button, { 'aria-selected': true }, 'Tab'),
        surfaces: (theme, face) => [litKeySurface(theme, face, 'daw-key-on-line')],
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-brass',
        element: primaryButton,
        surfaces: (theme) => gradientSurfaces(theme, 'daw-brass'),
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-brass-hover',
        element: primaryButton,
        surfaces: (theme) => gradientSurfaces(theme, 'daw-brass-hover'),
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-brass-pressed',
        element: primaryButton,
        surfaces: (theme) => gradientSurfaces(theme, 'daw-brass-pressed'),
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-cap',
        element: () => createElement(Slider, { 'aria-label': 'Level', defaultValue: [50] }),
        surfaces: (theme) => gradientSurfaces(theme, 'daw-cap'),
        foreground: (theme, _face, container) => pointerColor(theme, container),
        minimum: 3,
    },
    {
        utility: 'daw-knob-cap',
        element: () => createElement(RotaryKnob, { value: 50, onChange: () => undefined, label: 'Gain' }),
        surfaces: (theme) => conicSurfaces(theme, 'daw-knob-cap'),
        foreground: (theme, _face, container) => pointerColor(theme, container),
        minimum: 3,
    },
];
