import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { render, screen } from '@testing-library/react';
import { compile } from 'tailwindcss';
import { describe, it, expect } from 'vitest';

import { readStylesheet } from '#/styles/testing/readStylesheet';

import { ScreenFrame } from '../ScreenFrame';

const nestedInDisplaySurface = 'in-[.daw-display-surface]:shadow-none';

describe('ScreenFrame', () => {
    it('draws its own inset shadow by default', () => {
        render(<ScreenFrame>body</ScreenFrame>);
        expect(screen.getByText('body')).toHaveClass('shadow-elevation-inset');
    });

    it('carries the class that drops its shadow inside a daw-display-surface', () => {
        render(<ScreenFrame>body</ScreenFrame>);
        expect(screen.getByText('body')).toHaveClass(nestedInDisplaySurface);
    });

    it('emits a shadow-none rule scoped to daw-display-surface descendants', async () => {
        const stylesDirectory = resolve(process.cwd(), 'src/styles');
        const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');
        const mainStylesheet = readStylesheet('src/styles/main.css');
        const compiler = await compile(mainStylesheet, {
            base: stylesDirectory,
            loadStylesheet: (id, base) => {
                const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
                return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
            },
        });
        const css = compiler.build([nestedInDisplaySurface]);
        const scopedSelector = String.raw`:where(:is(.daw-display-surface)) .in-\[\.daw-display-surface\]\:shadow-none`;
        const start = css.indexOf(`${scopedSelector} {`);

        expect(start).toBeGreaterThan(-1);
        expect(css.slice(start, css.indexOf('}', start))).toContain('--tw-shadow: 0 0 #0000');
    });
});
