import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

// Brass is the fill of the primary action. Anything that is on or selected uses `lit`, and a hover
// or a secondary action uses the text colours.
const filesAllowedToUsePrimary = [
    'components/daw/LatchButton.tsx',
    'components/ui/button.tsx',
    'modules/GrandBoule/presentations/components/GrandBouleControls.tsx',
    'modules/Grinder/presentations/views/GrinderPanel.tsx',
    'modules/WorkspaceShell/presentations/components/ErrorBoundary.tsx',
    'modules/WorkspaceShell/presentations/views/AppShell.tsx',
];

const utilities = [
    'accent',
    'bg',
    'border(?:-(?:[trblxyse]|bs|be))?',
    'caret',
    'decoration',
    'divide',
    'drop-shadow',
    'fill',
    'from',
    'inset-ring',
    'inset-shadow',
    'outline',
    'placeholder',
    'ring',
    'ring-offset',
    'shadow',
    'stroke',
    'text',
    'text-shadow',
    'to',
    'via',
].join('|');

// A variant (`focus:`), an opacity (`/10`) and either `!` sit outside the matched utility name. A
// script reads the token by its quoted name; the theme's own CSS declarations are unquoted.
const primaryUse = new RegExp(
    [
        `(?<![\\w-])(?:${utilities})-primary(?:-foreground)?(?![\\w-])`,
        `\\(--color-primary(?:-foreground)?(?![\\w-])`,
        `['"\`]--color-primary(?:-foreground)?['"\`]`,
    ].join('|'),
    'u'
);

const sourceRoot = resolve(process.cwd(), 'src');

function listShippedSources(): string[] {
    return readdirSync(sourceRoot, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.(?:tsx?|css)$/u.test(entry.name))
        .map((entry) => relative(sourceRoot, join(entry.parentPath, entry.name)).split(sep).join('/'))
        .filter((path) => !path.split('/').includes('__tests__'));
}

// Enough files at once to overlap the reads, few enough to stay under the open-file limit.
const FILES_PER_READ_GROUP = 64;

async function listFilesUsingPrimary(): Promise<string[]> {
    const paths = listShippedSources();
    const filesUsingPrimary: string[] = [];
    for (let start = 0; start < paths.length; start += FILES_PER_READ_GROUP) {
        const group = paths.slice(start, start + FILES_PER_READ_GROUP);
        const sources = await Promise.all(group.map((path) => readFile(join(sourceRoot, path), 'utf8')));
        filesUsingPrimary.push(...group.filter((_path, index) => primaryUse.test(sources[index] ?? '')));
    }
    return filesUsingPrimary;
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
    ])('reads %s as a use of primary', (className) => {
        expect(primaryUse.test(`className="${className}"`)).toBe(true);
    });

    it.each(["resolveToken('--color-primary', '#000')", "resolveToken('--color-primary-foreground', '#000')"])(
        'reads %s as a use of primary',
        (source) => {
            expect(primaryUse.test(source)).toBe(true);
        }
    );

    it.each(['text-text-primary', 'text-accent-primary', 'hover:bg-lit/10', '--color-primary: #cf9d58;'])(
        'does not read %s as a use of primary',
        (text) => {
            expect(primaryUse.test(text)).toBe(false);
        }
    );

    // The one case that reads all of src, which takes longer than the default limit on a loaded machine.
    it('keeps primary to the button and the listed skip links and error screen', async () => {
        const filesUsingPrimary = await listFilesUsingPrimary();

        expect(filesUsingPrimary.sort()).toEqual(filesAllowedToUsePrimary);
    }, 60_000);
});
