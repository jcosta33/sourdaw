/**
 * The colours the control utilities paint, read from the shipped rules, for specs that measure text
 * and pointers against them in both themes.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { stylesheetRules } from './mainStylesheetRules';
import { readStylesheet } from './readStylesheet';
import { readColour, surfaceBackdrops } from './surfaceBackdrops';
import {
    contrastRatio,
    darkDeclarations,
    lightDeclarations,
    mix,
    readThemeToken,
    withLightnessAndChroma,
    type Theme,
} from './themeTokens';

function readStyleSource(name: string): string {
    return readStylesheet(`src/styles/${name}`).replaceAll(/\/\*[\s\S]*?\*\//gu, '');
}

const mainStylesheet = readStyleSource('main.css');

const KEY_DECLARATION = /(?<![\w-])--key-(?:label-tone|light-strength|light)\s*:/u;

// The helpers read the tone and the strength from the two theme blocks, and the light from the
// element's class. A declaration anywhere else would change what is painted unread.
const tokensOutsideThemes = readStyleSource('tokens.css')
    .replaceAll(/^@theme\s*\{[^}]*\}/gmu, '')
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

export function utilityBody(utility: string): string {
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
    /^(?:var\((--[\w-]+)\)|color-mix\(\s*in srgb,\s*var\((--[\w-]+)\),\s*white (\d+)%\s*\))(?:\s+(?:[\d.]+(?:px|%)|calc\(100% - [\d.]+px\)))?$/u;

/** The comma-separated parts of a CSS list, not split inside brackets. */
export function cssList(list: string): string[] {
    const found: string[] = [];
    let depth = 0;
    let part = '';
    for (const character of list) {
        if (character === ',' && depth === 0) {
            found.push(part.trim());
            part = '';
            continue;
        }
        depth += character === '(' ? 1 : 0;
        depth -= character === ')' ? 1 : 0;
        part += character;
    }
    found.push(part.trim());
    return found;
}

// The layers a face may draw over or under its vertical gradient.
const CAP_LINE_LAYER =
    /^linear-gradient\(\s*var\(--cap-line-turn, 90deg\),\s*transparent calc\(50% - 0\.5px\),\s*var\((--[\w-]+)\) 0 calc\(50% \+ 0\.5px\),\s*transparent 0\s*\)$/u;
const STRIPE_LAYER = /^repeating-linear-gradient\(\s*0deg,(.*)\)$/u;
const STRIPE_STOP = /^(?:transparent|rgb\((\d+) (\d+) (\d+) \/ (\d*\.?\d+)\))(?: [\d.]+(?:px)?){2}$/u;
const VERTICAL_LAYER = /^linear-gradient\(\s*180deg,(.*)\)$/u;

/** The layers of the utility's one background, outside forced colours. */
function backgroundLayers(utility: string): string[] {
    const rule = utilityBody(utility).split('@media')[0] ?? '';
    const [only, ...others] = Array.from(rule.matchAll(/(?<![\w-])background(?:-image)?:\s*([^;]+);/gu));
    if (only === undefined || others.length > 0) {
        throw new Error(`${utility} has no single background to read`);
    }
    return cssList((only[1] ?? '').replaceAll(/\s+/gu, ' '));
}

/** The slider cap's line, read from the layer that draws it across the middle of the cap. */
function sliderCapLine(theme: Theme, face: Element): Painted | undefined {
    const token = backgroundLayers('daw-cap')
        .map((layer) => CAP_LINE_LAYER.exec(layer)?.[1])
        .find((found) => found !== undefined);
    return token !== undefined && face.classList.contains('daw-cap') ? tokenColor(theme, token) : undefined;
}

type Stripe = { readonly name: string; readonly hex: string; readonly alpha: number };

/** The colours of a repeating stripe layer, each of which lies over the whole face. */
function stripesOf(utility: string, stops: string): Stripe[] {
    return cssList(stops).flatMap((stop) => {
        const match = STRIPE_STOP.exec(stop);
        if (match === null) {
            throw new Error(`${utility} has a stripe stop that cannot be read: ${stop}`);
        }
        const [, red, green, blue, alpha] = match;
        if (red === undefined || green === undefined || blue === undefined || alpha === undefined) {
            return [];
        }
        const hex = [red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('');
        return [{ name: `rgb(${red} ${green} ${blue} / ${alpha})`, hex: `#${hex}`, alpha: Number(alpha) }];
    });
}

// How far down a key its label begins at the earliest. A stripe over the face above that has no glyph on it.
const LABEL_TOP = 0.2;

/** The vertical gradient and the stripes over it. A layer this does not know would be painted unmeasured. */
function faceLayers(utility: string): { gradient: string; stripes: Stripe[] } {
    const gradients: string[] = [];
    const stripes: Stripe[] = [];
    for (const layer of backgroundLayers(utility)) {
        const stripeStops = STRIPE_LAYER.exec(layer)?.[1];
        const gradient = VERTICAL_LAYER.exec(layer)?.[1];
        if (stripeStops !== undefined) {
            stripes.push(...stripesOf(utility, stripeStops));
        } else if (gradient !== undefined) {
            gradients.push(gradient);
        } else if (!CAP_LINE_LAYER.test(layer)) {
            throw new Error(`${utility} has a layer that is not measured: ${layer}`);
        }
    }
    const [gradient, ...others] = gradients;
    if (gradient === undefined || others.length > 0) {
        throw new Error(`${utility} has no single vertical gradient`);
    }
    return { gradient, stripes };
}

/** The stops a vertical gradient runs through. */
function gradientStops(utility: string, gradient: string): Stop[] {
    const stops = cssList(gradient).map((part) => {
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

/** The shipped rule of a key that is on. */
export function litKeyRule(utility: string): string {
    return utilityBody(utility);
}

// A shading gradient over one ground colour, which a caller's `bg-*` class replaces.
const SHADED_GROUND = /background:\s*linear-gradient\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\),\s*var\(--[\w-]+\);/u;

// A face that is one token, with no image over it.
const FLAT_GROUND = /background(?:-color)?:\s*var\((--[\w-]+)\);/u;

/** The one ground colour of a utility whose background is a single token. */
export function flatSurface(theme: Theme, utility: string): Surface {
    const token = FLAT_GROUND.exec(utilityBody(utility))?.[1];
    if (token === undefined) {
        throw new Error(`${utility} has no single ground colour`);
    }
    return { name: `${utility} ${token}`, color: readThemeToken(theme, token) };
}

export function gradientSurfaces(theme: Theme, utility: string): Surface[] {
    if (FLAT_GROUND.test(utilityBody(utility))) {
        return [flatSurface(theme, utility)];
    }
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
    const { gradient, stripes } = faceLayers(utility);
    const painted = gradientStops(utility, gradient).map(({ token, white }) => ({
        name: white === 0 ? `${utility} ${token}` : `${utility} ${token} with ${white * 100}% white`,
        color: mix('#ffffff', readThemeToken(theme, token), white),
    }));
    return [...painted, ...stripedSurfaces(utility, painted, stripes)];
}

/** What a label lies on under each stripe: the face where a label begins at the earliest, and its base. */
function stripedSurfaces(utility: string, stops: readonly Surface[], stripes: readonly Stripe[]): Surface[] {
    const [top] = stops;
    const base = stops.at(-1);
    if (stripes.length === 0 || top === undefined || base === undefined) {
        return [];
    }
    const labelled = [{ name: `${utility} where a label begins`, color: mix(base.color, top.color, LABEL_TOP) }, base];
    return stripes.flatMap((stripe) =>
        labelled.map((surface) => ({
            name: `${surface.name} under ${stripe.name}`,
            color: mix(stripe.hex, surface.color, stripe.alpha),
        }))
    );
}

/** The switch bulb and the socket it sits in, as `daw-bulb` paints them. */
export function bulbColors(theme: Theme): { bulb: Painted; socket: Painted } {
    const seat = /box-shadow:\s*0 0 0 1px var\((--[\w-]+)\),/u.exec(utilityBody('daw-bulb'))?.[1];
    if (seat === undefined) {
        throw new Error('daw-bulb draws no socket');
    }
    return { bulb: flatSurface(theme, 'daw-bulb'), socket: tokenColor(theme, seat) };
}

const TRANSPORT_GLYPHS = 'src/modules/WorkspaceShell/presentations/views/Transport/TransportGlyphs.tsx';

/** The outline and the two fills of the transport's Record circle, as `RecordGlyph` names them. */
export function recordGlyphColors(theme: Theme): { outline: Painted; rest: Painted; recording: Painted } {
    const source = readFileSync(resolve(process.cwd(), TRANSPORT_GLYPHS), 'utf8');
    const glyph = /const RecordGlyph = [\s\S]*?<\/svg>/u.exec(source)?.[0] ?? '';
    const outline = /(?<![\w:-])stroke-([a-z][a-z-]*)/u.exec(glyph)?.[1];
    const [, recording, rest] = /recording\s*\?\s*'fill-([a-z-]+) [^']*'\s*:\s*'fill-([a-z-]+) /u.exec(glyph) ?? [];
    if (outline === undefined || recording === undefined || rest === undefined) {
        throw new Error('RecordGlyph names no readable outline and fills');
    }
    return {
        outline: tokenColor(theme, `--color-${outline}`),
        rest: tokenColor(theme, `--color-${rest}`),
        recording: tokenColor(theme, `--color-${recording}`),
    };
}

/**
 * The value of the element's one `[property:value]` class. Any other class that sets the property,
 * such as a variant-prefixed one, could change what is painted unread, so it throws.
 */
export function ownValue(element: Element, property: string): string | undefined {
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

/** The light a key has with no `--key-light` of its own, as the label's rule names it. */
function fallbackLight(): string {
    const rule = KEY_LABEL_DECLARATION.exec(mainStylesheet)?.[1] ?? '';
    const token = /var\(--key-light,\s*var\((--[\w-]+)\)\)/u.exec(rule)?.[1];
    if (token === undefined) {
        throw new Error('--color-key-label names no fallback light');
    }
    return token;
}

/** The light a key is given by its `--key-light` class; the label rule's fallback otherwise. */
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

// The fill the lit dot paints.
const LAMP_FILL = 'var(--lamp, var(--color-lamp))';

/** The declarations of the lit dot, outside forced colours. */
function litDot(property: string): string {
    const dotRules = stylesheetRules().filter(
        ({ selector, conditional }) =>
            conditional.length === 0 &&
            selector.includes("aria-pressed='true'") &&
            selector.includes('.daw-lamp') &&
            selector.endsWith('::before')
    );
    const values = dotRules
        .flatMap(({ declarations }) => declarations)
        .filter((declaration) => declaration.property === property);
    const [only, ...others] = values;
    if (only === undefined || others.length > 0) {
        throw new Error(`Expected one ${property} on the lit lamp`);
    }
    return only.value;
}

/** Whether the key's lamp is its own icon, in any state, rather than the dot before its label. */
function lightsIcon(key: Element): boolean {
    return Array.from(key.classList).some((name) => name === 'daw-lamp-icon' || name.endsWith(':daw-lamp-icon'));
}

/** The rule that colours a lit icon: the icon itself, weighing nothing, and only outside forced colours. */
function paintsLitIcon(): boolean {
    return stylesheetRules().some(
        ({ selector, conditional, declarations }) =>
            selector === ":where([class*='daw-lamp-icon'] svg)" &&
            conditional.join() === '@media (forced-colors: none)' &&
            declarations.some(
                ({ property, value }) => property === 'color' && value === 'var(--lit-icon, currentColor)'
            )
    );
}

/** The tokens `daw-lamp-icon` lights an icon with. */
function iconRule(): { colour: string; lightness: string } {
    const body = utilityBody('daw-lamp-icon');
    const colour = /(?<![\w-])--lit-icon:\s*var\(--lamp, var\((--[\w-]+)\)\);/u.exec(body)?.[1];
    const lightness = /(?<![\w-])--lamp-lightness:\s*var\((--[\w-]+)\);/u.exec(body)?.[1];
    if (colour === undefined || lightness === undefined || !paintsLitIcon()) {
        throw new Error('daw-lamp-icon does not give the icon the --lamp colour outside forced colours');
    }
    return { colour, lightness };
}

/** The colour of a lit key's lamp: the element's own `--lamp`, its tone lifted as the rule mixes it, or the shared one. */
export function lampColor(theme: Theme, key: Element): Painted {
    if (litDot('background-color') !== LAMP_FILL) {
        throw new Error('The lamp dot does not paint the --lamp colour');
    }
    const icon = lightsIcon(key) ? iconRule() : undefined;
    const own = ownValue(key, '--lamp');
    if (own !== undefined) {
        const token = /^var\((--[\w-]+)\)$/u.exec(own)?.[1];
        if (token === undefined) {
            throw new Error(`--lamp is not a token: ${own}`);
        }
        return tokenColor(theme, token);
    }
    if (!key.classList.contains('daw-lamp-tone')) {
        return tokenColor(theme, icon?.colour ?? '--color-lamp');
    }
    const tone = 'oklch(from var(--key-light) var(--lamp-lightness) var(--lamp-chroma) h)';
    if (!utilityBody('daw-lamp-tone').includes(tone)) {
        throw new Error('daw-lamp-tone does not take its hue from its light');
    }
    const light = keyLightToken(key);
    const lightness = lampShare(theme, key, icon?.lightness ?? '--lamp-lightness', 'l');
    const chroma = lampShare(theme, key, '--lamp-chroma', 'c');
    return {
        name: `lamp ${light} at lightness ${lightness ?? 'its own'}, chroma ${chroma ?? 'its own'}`,
        color: withLightnessAndChroma(readThemeToken(theme, light), lightness, chroma),
    };
}

/** A lamp's themed lightness or chroma; `undefined` where the theme keeps the tone's own. */
function lampShare(theme: Theme, key: Element, token: string, own: 'l' | 'c'): number | undefined {
    const value = ownValue(key, token) ?? readThemeToken(theme, token);
    if (value === own) {
        return undefined;
    }
    if (!/^\d*\.?\d+$/u.test(value)) {
        throw new Error(`${token} is neither a number nor ${own}: ${value}`);
    }
    return Number(value);
}

/**
 * What a lit lamp is seen against: the pressed floor for a lit icon; for the dot, its socket where the theme
 * has one, and the floor otherwise.
 */
export function lampGround(theme: Theme, key: Element): Surface {
    if (lightsIcon(key)) {
        return litKeySurface(theme);
    }
    if (!litDot('box-shadow').startsWith('0 0 0 1px var(--color-lamp-seat),')) {
        throw new Error('The lamp dot draws no socket');
    }
    const seat = tokenColor(theme, '--color-lamp-seat');
    return seat.color === 'transparent' ? tokenColor(theme, '--color-recess-floor') : seat;
}

/** A key that is on: the flat recess. */
export function litKeySurface(theme: Theme): Surface {
    const body = litKeyRule('daw-key-on');
    // The recess is one flat floor: the rule must add no paint of its own over it.
    if (!body.includes('@apply daw-recess;') || /(?<![\w-])background/u.test(body)) {
        throw new Error('daw-key-on is not the flat recess');
    }
    const floor = flatSurface(theme, 'daw-recess');
    return { name: `daw-key-on ${floor.name}`, color: floor.color };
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
 * The label of a key that reads `--key-text`, in the state a variant prefix names (`hover:`, `aria-pressed:`);
 * a state that moves the variable nowhere keeps the resting colour.
 */
export function keyTextColor(theme: Theme, key: Element, prefix = ''): Painted {
    for (const wanted of [prefix, '']) {
        const opening = `${wanted}[--key-text:var(`;
        const className = Array.from(key.classList).find((name) => name.startsWith(opening) && name.endsWith(')]'));
        if (className !== undefined) {
            return tokenColor(theme, className.slice(opening.length, -2));
        }
    }
    throw new Error(`No --key-text among: ${key.className}`);
}

/**
 * The colour a text class paints on an element of the key `key`, or `undefined` for a text class that
 * is not a colour.
 */
export function textColor(theme: Theme, className: string, key: Element): Painted | undefined {
    if (className === 'text-(--key-text)') {
        return keyTextColor(theme, key);
    }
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
    const measured = surfaces.map((surface) => ({ surface, ratio: contrastRatio(foreground.color, surface.color) }));
    return measured
        .filter(({ ratio }) => ratio < minimum)
        .map(({ surface, ratio }) => `${theme}: ${foreground.name} on ${surface.name} is ${ratio.toFixed(2)}:1`);
}

// The one shade drawn over a conic cap: a token at its heaviest at the top, gone by 72% of the radius.
const CAP_SHADE = /radial-gradient\(\s*ellipse 90% 80% at 50% 8%,\s*var\((--[\w-]+)\),\s*transparent 72%\s*\)/u;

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
    const shadeToken = CAP_SHADE.exec(body)?.[1];
    if (shadeToken === undefined || body.match(/-gradient\(/gu)?.length !== 2) {
        throw new Error(`${utility} is not its conic gradient under the one known radial shade`);
    }
    const shade = readColour(theme, `var(${shadeToken})`);
    return Array.from(tokens).flatMap((token) => {
        const bare = readThemeToken(theme, token);
        return [
            { name: `${utility} ${token}`, color: bare },
            {
                name: `${utility} ${token} under ${shadeToken}`,
                color: mix(shade.hex, bare, shade.alpha),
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
type ControlFace<Name extends string> = {
    readonly utility: Name;
    readonly surfaces: (theme: Theme, face: Element) => Surface[];
    readonly foreground: (theme: Theme, face: Element, container: HTMLElement) => Painted | undefined;
    readonly minimum: 3 | 4.5;
};

/** Types each row of the table while keeping its utility names as the only ones there are. */
function controlFaces<Name extends string>(faces: readonly ControlFace<Name>[]): readonly ControlFace<Name>[] {
    return faces;
}

export const CONTROL_FACES = controlFaces([
    {
        utility: 'daw-key-on',
        surfaces: (theme) => [litKeySurface(theme)],
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-brass',
        surfaces: (theme) => gradientSurfaces(theme, 'daw-brass'),
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-brass-hover',
        surfaces: (theme) => gradientSurfaces(theme, 'daw-brass-hover'),
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-brass-pressed',
        surfaces: (theme) => gradientSurfaces(theme, 'daw-brass-pressed'),
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-cap',
        surfaces: (theme) => gradientSurfaces(theme, 'daw-cap'),
        foreground: (theme, face) => sliderCapLine(theme, face),
        minimum: 3,
    },
    {
        utility: 'daw-knob-cap',
        surfaces: (theme) => conicSurfaces(theme, 'daw-knob-cap'),
        foreground: (theme, _face, container) => pointerColor(theme, container),
        minimum: 3,
    },
]);
