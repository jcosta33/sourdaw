import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { readStylesheet } from '#/styles/testing/readStylesheet';

const sourceRoot = resolve(process.cwd(), 'src');
const stylesDirectory = resolve(sourceRoot, 'styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

async function compileClass(className: string): Promise<string> {
    const compiler = await compile(readStylesheet('src/styles/main.css'), {
        base: stylesDirectory,
        loadStylesheet: (id, base) => {
            const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
            return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
        },
    });
    return compiler.build([className]);
}

describe('the track list header shadow', () => {
    it('keeps the variable in the bracketed list of the track list header', async () => {
        const header = readFileSync(
            resolve(sourceRoot, 'modules/Arrangement/presentations/views/TrackListHeader.tsx'),
            'utf8'
        );
        const className = /shadow-\[[^\s"']*--shadow-timeline-header[^\s"']*\]/u.exec(header)?.[0] ?? '';

        expect(await compileClass(className)).toContain('var(--shadow-timeline-header)');
    });
});
