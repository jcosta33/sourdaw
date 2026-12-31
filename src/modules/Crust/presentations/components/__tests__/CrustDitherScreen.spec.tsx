import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { stubCrustScreenSize } from '../../../__tests__/stubCrustScreenSize';
import { type CrustPatch } from '../../../models/CrustPatch';
import { CrustDitherScreen } from '../CrustDitherScreen';

const EVERY_NOISE = 'Dither noise: 16-bit −93 dB, 24-bit −141 dB, 32-bit −190 dB';

function renderDither(dither: CrustPatch['dither'], outputBitDepth: CrustPatch['outputBitDepth'] = 24) {
    const { container } = render(
        <CrustDitherScreen dither={dither} outputBitDepth={outputBitDepth} sampleRate={48_000} />
    );
    const rows = () => Array.from(container.querySelectorAll('[data-slot="noise-floor"]'));

    return {
        picture: screen.getByRole('img', { name: /^A tone fading/u }),
        rows,
        chosen: () => rows().filter((row) => row.getAttribute('data-chosen') === 'true'),
        noise: () => container.querySelector('[data-slot="fade-noise"]')?.getAttribute('d'),
    };
}

describe('Crust dither screen', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('lists the noise each word length leaves', () => {
        const { rows } = renderDither('off');

        expect(rows().map((row) => row.textContent)).toEqual(['16-bit−93 dB', '24-bit−141 dB', '32-bit−190 dB']);
    });

    it('fades to silence with no noise and no word length lit when dither is off', () => {
        const { picture, chosen, noise } = renderDither('off');

        expect(picture).toHaveAccessibleName(
            `A tone fading to silence with no dither, which adds no noise. ${EVERY_NOISE}`
        );
        expect(chosen()).toHaveLength(0);
        expect(noise()).toBe('');
    });

    it.each<[CrustPatch['dither'], CrustPatch['outputBitDepth'], string]>([
        ['tpdf16', 24, '16-bit'],
        ['tpdf24', 16, '24-bit'],
        ['powr2', 32, '32-bit'],
    ])('ends %s with %i stored in the noise of the depth it runs', (dither, stored, depth) => {
        const { picture, chosen } = renderDither(dither, stored);

        expect(picture).toHaveAccessibleName(`A tone fading into the noise of a ${depth} output. ${EVERY_NOISE}`);
        expect(chosen()).toHaveLength(1);
        expect(chosen()[0]).toHaveTextContent(depth);
    });

    it.each([
        [426, ['0', '−50', '−100', '−150', '−200 dB']],
        [285, ['0', '−100', '−200 dB']],
    ])('names only levels that stand apart on a %i px screen, and keeps every line', (width, expected) => {
        stubCrustScreenSize({ width, height: 110 });
        const { picture } = renderDither('off');

        const labels = Array.from(picture.querySelectorAll('[data-slot="level-label"]'), (label) => label.textContent);

        expect(labels).toEqual(expected);
        expect(picture.querySelectorAll('path[d$="V84"]')).toHaveLength(5);
    });

    it('draws the noise the dither adds around the fading tone', () => {
        const { noise } = renderDither('tpdf16');

        expect(noise()).not.toBe('');
    });
});
