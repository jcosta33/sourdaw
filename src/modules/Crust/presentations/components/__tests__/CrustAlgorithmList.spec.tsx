import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CrustAlgorithmList } from '../CrustAlgorithmList';

const NAMES = ['Transparent', 'Punchy', 'Dynamic', 'Allround', 'Aggressive', 'Bus', 'Safe', 'Wall'];

function renderList(patch: Partial<CrustPatch> = {}) {
    const setParam = vi.fn<(key: keyof CrustPatch, value: unknown) => void>();
    const rendered = render(<CrustAlgorithmList patch={{ ...DEFAULT_CRUST_PATCH, ...patch }} setParam={setParam} />);

    return {
        setParam,
        rerenderPatch: (next: Partial<CrustPatch>) =>
            rendered.rerender(<CrustAlgorithmList patch={{ ...DEFAULT_CRUST_PATCH, ...next }} setParam={setParam} />),
    };
}

function row(name: string): HTMLElement {
    return within(screen.getByRole('group', { name: 'Limiter algorithm' })).getByRole('button', { name });
}

function drawnLine(name: string): string {
    const line = row(name).querySelector('[data-slot="curve-line"]')?.getAttribute('d');
    if (!line) {
        throw new Error(`The ${name} row draws no line`);
    }
    return line;
}

describe('Crust algorithm list', () => {
    it('offers the eight algorithms in order under a heading that says what the drawings show', () => {
        renderList();

        const group = within(screen.getByRole('group', { name: 'Limiter algorithm' }));
        const rows = group.getAllByRole('button');
        expect(rows).toHaveLength(NAMES.length);
        for (const [index, name] of NAMES.entries()) {
            expect(rows[index]).toHaveAccessibleName(name);
        }
        expect(screen.getByRole('heading', { level: 2, name: 'Algorithm' })).toBeVisible();
        expect(screen.getByText('After one 6 dB hit, 0.5 s')).toBeVisible();
    });

    it('presses the algorithm the patch runs', () => {
        renderList({ style: 'loud', algorithm: 'wall' });

        expect(row('Wall')).toHaveAttribute('aria-pressed', 'true');
        expect(row('Transparent')).toHaveAttribute('aria-pressed', 'false');
    });

    it('writes the algorithm alone when a row is chosen', () => {
        const { setParam } = renderList();

        fireEvent.click(row('Punchy'));

        expect(setParam).toHaveBeenCalledExactlyOnceWith('algorithm', 'punchy');
    });

    it('draws each row with its own algorithm and redraws it for the patch timing', () => {
        const { rerenderPatch } = renderList();
        const punchy = drawnLine('Punchy');
        expect(drawnLine('Safe')).not.toBe(punchy);

        rerenderPatch({ releaseAuto: false, release: 500 });

        expect(drawnLine('Punchy')).not.toBe(punchy);
    });
});
