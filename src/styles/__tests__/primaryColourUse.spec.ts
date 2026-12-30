import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import { colourUtilities, primaryUse } from '../testing/primaryUse';
import { readStylesheet } from '../testing/readStylesheet';

// Brass is the fill of the primary action. Anything that is on or selected uses `lit`, and a hover
// or a secondary action uses the text colours.
const filesAllowedToUsePrimary = [
    'components/ui/button.tsx',
    'modules/GrandBoule/presentations/components/GrandBouleControls.tsx',
    'modules/Grinder/presentations/views/GrinderPanel.tsx',
    'modules/WorkspaceShell/presentations/components/ErrorBoundary.tsx',
    'modules/WorkspaceShell/presentations/views/AppShell.tsx',
    'styles/main/controls-keys.css',
];

const brassUtilities = ['daw-brass', 'daw-brass-hover', 'daw-brass-pressed'];

const sourceRoot = resolve(process.cwd(), 'src');

// Classes and canvas colours live in presentation code, so the other TypeScript files are not read.
const presentationSource = /\.(?:tsx|css)$|(?:^|\/)(?:presentations|components|styles)\/.*\.ts$/u;

// Specs and these two helpers, which read styles for them, name these utilities and draw nothing.
const styleReaders = ['styles/testing/controlSurfaces.ts', 'styles/testing/primaryUse.ts'];

function isTestCode(path: string): boolean {
    return path.split('/').includes('__tests__') || styleReaders.includes(path);
}

// The two class strings of the brass latch key. Its other sizes and variants are held to the rule.
const allowedStrings = new Map([
    [
        'components/daw/LatchButton.tsx',
        [
            "'bg-primary daw-brass hover:daw-brass-hover active:daw-brass-pressed data-[active=true]:daw-brass-pressed'",
            "'text-primary-foreground'",
        ],
    ],
]);

/** The file's text without the strings it is allowed, each taken out once. */
function heldSource(path: string): string {
    let source = readFileSync(join(sourceRoot, path), 'utf8');
    for (const allowed of allowedStrings.get(path) ?? []) {
        source = source.replace(allowed, "''");
    }
    return source;
}

function listPresentationSources(): string[] {
    const files = readdirSync(sourceRoot, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    const sourcePaths = files.map((file) =>
        relative(sourceRoot, join(file.parentPath, file.name)).split(sep).join('/')
    );
    return sourcePaths.filter((path) => presentationSource.test(path) && !isTestCode(path));
}

describe('primary colour use', () => {
    it.each([
        'bg-primary',
        'focus:bg-primary',
        'bg-primary/10',
        '!bg-primary',
        'bg-primary!',
        'border-t-primary',
        'hover:text-primary/80',
        'data-[active=true]:[&>span]:text-primary-foreground',
        'bg-[var(--color-primary)]',
        'bg-(--color-primary)',
        'daw-brass',
        'hover:daw-brass-hover',
        'data-[active=true]:daw-brass-pressed',
    ])('reads %s as a use of primary', (className) => {
        expect(primaryUse.test(`className="${className}"`)).toBe(true);
    });

    it.each(["resolveToken('--color-primary', '#000')", "resolveToken('--color-primary-foreground', '#000')"])(
        'reads %s as a use of primary',
        (source) => {
            expect(primaryUse.test(source)).toBe(true);
        }
    );

    it.each([
        'text-text-primary',
        'text-accent-primary',
        'hover:bg-lit/10',
        '--color-primary: #cf9d58;',
        'bg-[var(--color-brass-top)]',
    ])('does not read %s as a use of primary', (text) => {
        expect(primaryUse.test(text)).toBe(false);
    });

    // The brass utilities paint with the brass colours, so only their own names read as primary.
    it('lets nothing in main.css use primary', () => {
        let rules = readStylesheet('src/styles/main.css');
        for (const utility of brassUtilities) {
            const header = `@utility ${utility} {`;
            expect(rules).toContain(header);
            rules = rules.replace(header, '{');
        }

        expect(rules).not.toMatch(primaryUse);
    });

    // The copper is the brass key's: a part that wants it uses the key, not its colours.
    it('lets only controls-keys.css read the brass colours', () => {
        const brassColour = new RegExp(`--color-brass-|(?<![\\w-])(?:${colourUtilities})-brass-`, 'u');
        const readers = listPresentationSources()
            .filter((path) => path !== 'styles/tokens.css' && !path.startsWith('styles/tokens/'))
            .filter((path) => brassColour.test(readFileSync(join(sourceRoot, path), 'utf8')));

        expect(readers).toEqual(['styles/main/controls-keys.css']);
    }, 60_000);

    it('keeps primary to the button and the listed skip links and error screen', () => {
        const filesUsingPrimary = listPresentationSources().filter((path) => primaryUse.test(heldSource(path)));

        expect(filesUsingPrimary.sort()).toEqual(filesAllowedToUsePrimary);
        // A first read of these files on a loaded machine has taken longer than the default limit.
    }, 60_000);
});
