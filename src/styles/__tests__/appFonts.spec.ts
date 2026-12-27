import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const APP_FONTS_PATH = 'src/styles/appFonts.css';

const readStylesheet = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8');

const mainStylesheet = readStylesheet('src/styles/main.css');
const tokensStylesheet = readStylesheet('src/styles/tokens.css');
const appFontsStylesheet = readStylesheet(APP_FONTS_PATH);
const appFontsFile = resolve(process.cwd(), APP_FONTS_PATH);

const WOFF2_SIGNATURE = 'wOF2';
const LATIN_UPRIGHT_FILE = /-latin-\d+-normal\.woff2$/u;
const BARLOW_FILE = /\/@fontsource\/barlow\/files\//u;
const UPRIGHT_WEIGHTS = [300, 400, 500] as const;
const LATIN_CODEPOINTS = [0x41, 0x30] as const;
const COVERED_CODEPOINTS = [0x391, 0x411] as const;
const MUSIC_SIGN_CODEPOINTS = [0x266d, 0x266e, 0x266f] as const;

type FontFace = {
    readonly family: string;
    readonly style: string;
    readonly weights: readonly [number, number];
    readonly unicodeRange: string;
    readonly sizeAdjust: string | undefined;
    readonly sources: readonly string[];
};

const declarationOf = (body: string, property: string): string | undefined =>
    new RegExp(`${property}:\\s*([^;]+);`, 'u').exec(body)?.[1]?.trim();

const parseWeights = (value: string | undefined): readonly [number, number] => {
    const [low = '400', high = low] = (value ?? '').split(/\s+/u);
    return [Number(low), Number(high)];
};

const parseFontFaces = (css: string): readonly FontFace[] => {
    const withoutComments = css.replaceAll(/\/\*[\s\S]*?\*\//gu, '');
    return Array.from(withoutComments.matchAll(/@font-face\s*\{([^}]*)\}/gu), (match) => {
        const body = match[1] ?? '';
        return {
            family: (declarationOf(body, 'font-family') ?? '').replaceAll(/^['"]|['"]$/gu, ''),
            style: declarationOf(body, 'font-style') ?? '',
            weights: parseWeights(declarationOf(body, 'font-weight')),
            unicodeRange: declarationOf(body, 'unicode-range') ?? '',
            sizeAdjust: declarationOf(body, 'size-adjust'),
            sources: Array.from(body.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gu), (urlMatch) => urlMatch[1] ?? ''),
        };
    });
};

const faces = parseFontFaces(appFontsStylesheet);

const readTokenValue = (name: string): string => {
    const value = new RegExp(`${name}:\\s*([^;]+);`, 'u').exec(tokensStylesheet)?.[1];
    if (value === undefined) {
        throw new Error(`tokens.css does not define ${name}`);
    }
    return value.trim();
};

const readTokenFamilies = (name: string): readonly string[] =>
    readTokenValue(name)
        .split(',')
        .map((family) => family.trim().replaceAll(/^['"]|['"]$/gu, ''));

const tokenFirstFamily = (name: string): string => readTokenFamilies(name)[0] ?? '';

const coversCodepoint = (unicodeRange: string, codepoint: number): boolean =>
    unicodeRange.split(',').some((segment) => {
        const [start = '', end = start] = segment.trim().replace(/^U\+/u, '').split('-');
        return codepoint >= Number.parseInt(start, 16) && codepoint <= Number.parseInt(end, 16);
    });

const includesWeight = (face: FontFace, weight: number): boolean =>
    weight >= face.weights[0] && weight <= face.weights[1];

const appFamily = tokenFirstFamily('--font-sans');

const uprightFacesOf = (family: string): readonly FontFace[] =>
    faces.filter((face) => face.family === family && face.style === 'normal');

const isBarlowFile = (face: FontFace): boolean => face.sources.some((source) => BARLOW_FILE.test(source));

const weightStyleKeyOf = (face: FontFace): string => `${face.style} ${face.weights[0]}`;

// Inter files are named `<group>-normal.woff2` or `<group>-italic.woff2`; the group is shared by both styles.
const fontFileGroupOf = (source: string): string =>
    (source.split('/').at(-1) ?? source).replace(/-(normal|italic)\.woff2$/u, '');

describe('app fonts', () => {
    it('loads appFonts.css from main.css', () => {
        expect(mainStylesheet).toMatch(/@import\s+'\.\/appFonts\.css';/u);
    });

    it('references only existing WOFF2 files', () => {
        for (const face of faces) {
            for (const source of face.sources) {
                const filePath = resolve(dirname(appFontsFile), source);
                expect(existsSync(filePath), `${source} is missing`).toBe(true);
                const signature = readFileSync(filePath).subarray(0, WOFF2_SIGNATURE.length).toString('latin1');
                expect(signature, `${source} is not a WOFF2 file`).toBe(WOFF2_SIGNATURE);
            }
        }
    });

    it('declares the first family of every font token', () => {
        const declared = new Set(faces.map((face) => face.family));

        expect(declared.has(tokenFirstFamily('--font-sans'))).toBe(true);
        expect(declared.has(tokenFirstFamily('--font-display'))).toBe(true);
        expect(declared.has(tokenFirstFamily('--font-mono'))).toBe(true);
    });

    it('names the same first family in the display and sans tokens', () => {
        expect(tokenFirstFamily('--font-display')).toBe(tokenFirstFamily('--font-sans'));
    });

    it('keeps a generic fallback in each text and mono token', () => {
        expect(readTokenFamilies('--font-sans')).toContain('sans-serif');
        expect(readTokenFamilies('--font-display')).toContain('sans-serif');
        expect(readTokenFamilies('--font-mono')).toContain('monospace');
    });

    it('draws mono text with tabular figures', () => {
        expect(readTokenValue('--font-mono--font-feature-settings')).toBe("'tnum' 1");
    });

    it('points the default code and kbd font at the system code font', () => {
        expect(readTokenValue('--default-mono-font-family')).toBe('var(--font-code)');
        expect(readTokenValue('--font-code')).toContain('monospace');
    });

    it('covers the upright weights 300, 400 and 500 of the app family', () => {
        for (const weight of UPRIGHT_WEIGHTS) {
            // Inter's variable faces also carry the Barlow family name, so only Barlow files count as Barlow weights.
            const covered = uprightFacesOf(appFamily).some(
                (face) => isBarlowFile(face) && includesWeight(face, weight)
            );
            expect(covered, `no upright ${weight} face`).toBe(true);
        }
    });

    it('draws Latin A and 0 at 108% size-adjust in each upright weight', () => {
        for (const weight of UPRIGHT_WEIGHTS) {
            const latinFace = uprightFacesOf(appFamily).find(
                (face) => includesWeight(face, weight) && face.sources.some((source) => LATIN_UPRIGHT_FILE.test(source))
            );
            expect(latinFace, `no Latin upright ${weight} face`).toBeDefined();
            for (const codepoint of LATIN_CODEPOINTS) {
                expect(coversCodepoint(latinFace?.unicodeRange ?? '', codepoint)).toBe(true);
            }
            expect(latinFace?.sizeAdjust, `Latin upright ${weight} lacks size-adjust`).toBe('108%');
        }
    });

    it('covers Greek and Cyrillic with some app family face', () => {
        const familyFaces = uprightFacesOf(appFamily);
        for (const codepoint of COVERED_CODEPOINTS) {
            const covered = familyFaces.some((face) => coversCodepoint(face.unicodeRange, codepoint));
            expect(covered, `U+${codepoint.toString(16).toUpperCase()} has no face`).toBe(true);
        }
    });

    it('leaves the music signs flat, natural and sharp to the system font', () => {
        for (const codepoint of MUSIC_SIGN_CODEPOINTS) {
            const claimed = faces.some((face) => coversCodepoint(face.unicodeRange, codepoint));
            expect(claimed, `U+${codepoint.toString(16).toUpperCase()} is claimed by an @font-face`).toBe(false);
        }
    });

    it('declares one weight per face and gives every non-Barlow file group the Barlow weight and style pairs', () => {
        for (const face of faces) {
            expect(face.weights[0], `${face.sources.join(', ')} declares a weight range`).toBe(face.weights[1]);
        }

        const barlowPairs = new Set(faces.filter((face) => isBarlowFile(face)).map(weightStyleKeyOf));
        const pairsByGroup = new Map<string, Set<string>>();
        for (const face of faces.filter((candidate) => !isBarlowFile(candidate))) {
            for (const source of face.sources) {
                const group = fontFileGroupOf(source);
                const pairs = pairsByGroup.get(group) ?? new Set<string>();
                pairs.add(weightStyleKeyOf(face));
                pairsByGroup.set(group, pairs);
            }
        }

        expect(pairsByGroup.size).toBeGreaterThan(0);
        for (const [group, pairs] of pairsByGroup) {
            expect(Array.from(pairs).sort(), `${group} weight and style pairs`).toEqual(Array.from(barlowPairs).sort());
        }
    });
});
