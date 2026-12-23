import { readdirSync, readFileSync } from 'node:fs';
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
    'styles/main.css',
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

// Classes and canvas colours live in presentation code, so the other TypeScript files are not read.
const presentationSource = /\.(?:tsx|css)$|(?:^|\/)(?:presentations|components|styles)\/.*\.ts$/u;

function listPresentationSources(): string[] {
    const files = readdirSync(sourceRoot, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    const sourcePaths = files.map((file) =>
        relative(sourceRoot, join(file.parentPath, file.name)).split(sep).join('/')
    );
    return sourcePaths.filter((path) => presentationSource.test(path) && !path.split('/').includes('__tests__'));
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

    it('lets only the brass utilities use primary in main.css', () => {
        let others = readFileSync(join(sourceRoot, 'styles/main.css'), 'utf8');
        for (const utility of ['daw-brass', 'daw-brass-hover']) {
            const brass = new RegExp(`@utility ${utility} \\{[\\s\\S]*?\\n\\}`, 'u').exec(others)?.[0] ?? '';
            expect(brass).toMatch(primaryUse);
            others = others.replace(brass, '');
        }

        expect(others).not.toMatch(primaryUse);
    });

    it('keeps primary to the button and the listed skip links and error screen', () => {
        const filesUsingPrimary = listPresentationSources().filter((path) =>
            primaryUse.test(readFileSync(join(sourceRoot, path), 'utf8'))
        );

        expect(filesUsingPrimary.sort()).toEqual(filesAllowedToUsePrimary);
        // A first read of these files on a loaded machine has taken longer than the default limit.
    }, 60_000);
});
