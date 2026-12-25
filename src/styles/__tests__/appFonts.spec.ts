import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const mainStylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8');
const tokensStylesheet = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8');

const FONTSOURCE_IMPORT = /@import\s+'(@fontsource-variable\/[^']+)';/gu;

const FONT_IMPORTS = Array.from(mainStylesheet.matchAll(FONTSOURCE_IMPORT), (match) => match[1] ?? '');

const WOFF2_SIGNATURE = 'wOF2';
const LATIN_UPRIGHT_FILE = /-latin-(?:wght|\d+)-normal\.woff2$/u;
const REQUIRED_CODEPOINTS = [0x41, 0x30] as const;

type FontFace = {
    readonly family: string;
    readonly style: string;
    readonly unicodeRange: string;
    readonly sources: readonly string[];
    readonly cssPath: string;
};

const cssPathFor = (importPath: string): string => resolve(process.cwd(), 'node_modules', importPath);

const packageOf = (importPath: string): string => importPath.split('/')[1] ?? '';

const isItalicImport = (importPath: string): boolean => importPath.endsWith('-italic.css');

const parseFontFaces = (cssPath: string): readonly FontFace[] => {
    const css = readFileSync(cssPath, 'utf8').replaceAll(/\/\*[\s\S]*?\*\//gu, '');
    return Array.from(css.matchAll(/@font-face\s*\{([^}]*)\}/gu), (match) => {
        const body = match[1] ?? '';
        const family = /font-family:\s*['"]?([^'";]+?)['"]?\s*;/u.exec(body)?.[1] ?? '';
        const style = /font-style:\s*([^;]+);/u.exec(body)?.[1]?.trim() ?? '';
        const unicodeRange = /unicode-range:\s*([^;]+);/u.exec(body)?.[1]?.trim() ?? '';
        const sources = Array.from(
            body.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gu),
            (urlMatch) => urlMatch[1] ?? ''
        );
        return { family, style, unicodeRange, sources, cssPath };
    });
};

const allFontFaces = FONT_IMPORTS.flatMap((importPath) => parseFontFaces(cssPathFor(importPath)));

const readTokenFamilies = (name: string): readonly string[] => {
    const value = new RegExp(`${name}:\\s*([^;]+);`, 'u').exec(tokensStylesheet)?.[1];
    if (value === undefined) {
        throw new Error(`tokens.css does not define ${name}`);
    }
    return value.split(',').map((family) => family.trim().replaceAll(/^['"]|['"]$/gu, ''));
};

const tokenFirstFamily = (name: string): string => readTokenFamilies(name)[0] ?? '';

const coversCodepoint = (unicodeRange: string, codepoint: number): boolean =>
    unicodeRange.split(',').some((segment) => {
        const [start = '', end = start] = segment.trim().replace(/^U\+/u, '').split('-');
        return codepoint >= Number.parseInt(start, 16) && codepoint <= Number.parseInt(end, 16);
    });

describe('app fonts', () => {
    it('imports font stylesheets from main.css', () => {
        expect(FONT_IMPORTS.length).toBeGreaterThan(0);
    });

    it('imports an upright and an italic stylesheet for each of two font packages', () => {
        const packages = new Set(FONT_IMPORTS.map(packageOf));
        expect(packages.size).toBeGreaterThanOrEqual(2);

        for (const fontPackage of packages) {
            const imports = FONT_IMPORTS.filter((importPath) => packageOf(importPath) === fontPackage);
            expect(
                imports.some((importPath) => !isItalicImport(importPath)),
                `${fontPackage} has no upright sheet`
            ).toBe(true);
            expect(imports.some(isItalicImport), `${fontPackage} has no italic sheet`).toBe(true);
        }
    });

    it('references only existing WOFF2 files from the imported stylesheets', () => {
        for (const face of allFontFaces) {
            for (const source of face.sources) {
                const filePath = resolve(dirname(face.cssPath), source);
                expect(existsSync(filePath), `${source} is missing`).toBe(true);
                const signature = readFileSync(filePath).subarray(0, WOFF2_SIGNATURE.length).toString('latin1');
                expect(signature, `${source} is not a WOFF2 file`).toBe(WOFF2_SIGNATURE);
            }
        }
    });

    it('names the same first bundled family in the display and sans tokens, with a generic fallback', () => {
        const sans = readTokenFamilies('--font-sans');
        const display = readTokenFamilies('--font-display');
        const mono = readTokenFamilies('--font-mono');

        expect(display[0]).toBe(sans[0]);
        expect(sans).toContain('sans-serif');
        expect(display).toContain('sans-serif');
        expect(mono).toContain('monospace');
    });

    it('declares every bundled family named first by a token', () => {
        const declared = new Set(allFontFaces.map((face) => face.family));

        expect(declared.has(tokenFirstFamily('--font-sans'))).toBe(true);
        expect(declared.has(tokenFirstFamily('--font-display'))).toBe(true);
        expect(declared.has(tokenFirstFamily('--font-mono'))).toBe(true);
    });

    it('covers A and 0 with the Latin upright face of each token family', () => {
        for (const family of [tokenFirstFamily('--font-sans'), tokenFirstFamily('--font-mono')]) {
            const latinFace = allFontFaces.find(
                (face) =>
                    face.family === family &&
                    face.style === 'normal' &&
                    face.sources.some((source) => LATIN_UPRIGHT_FILE.test(source))
            );
            expect(latinFace, `${family} has no Latin upright face`).toBeDefined();
            for (const codepoint of REQUIRED_CODEPOINTS) {
                expect(coversCodepoint(latinFace?.unicodeRange ?? '', codepoint)).toBe(true);
            }
        }
    });
});
