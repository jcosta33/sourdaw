import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DEFAULT_BAND } from '../../../models/BacteriaPatch';
import { ModulePicture } from '../ModulePicture';

const renderFilter = (enabled: boolean) =>
    render(
        <ModulePicture moduleId="filter" band={DEFAULT_BAND} width={162} height={142} size="large" enabled={enabled} />
    ).container;

const pathOf = (container: HTMLElement, role: string) => container.querySelector(`path[data-role="${role}"]`);

describe('ModulePicture', () => {
    it('paints in theme colours, with system colours when colours are forced', () => {
        const container = renderFilter(true);

        expect(pathOf(container, 'line')).toHaveClass(
            'stroke-[var(--part-color,var(--color-device-bacteria))]',
            'forced-colors:stroke-[CanvasText]'
        );
        expect(pathOf(container, 'area')).toHaveClass(
            'fill-[var(--part-color,var(--color-device-bacteria))]',
            'forced-colors:fill-none'
        );
        expect(pathOf(container, 'grid')).toHaveClass('stroke-screen-grid');
        expect(pathOf(container, 'line')).toHaveAttribute('stroke-width', '1.6');
    });

    it('draws the line in the idle grey while its module is off', () => {
        const container = renderFilter(false);

        expect(pathOf(container, 'line')).toHaveClass('stroke-choice-idle', 'forced-colors:stroke-[GrayText]');
        expect(pathOf(container, 'line')).not.toHaveClass('stroke-[var(--part-color,var(--color-device-bacteria))]');
        expect(pathOf(container, 'area')).not.toHaveClass('fill-[var(--part-color,var(--color-device-bacteria))]');
    });

    it('is hidden from screen readers and carries no text', () => {
        const picture = renderFilter(true).querySelector('svg');

        expect(picture).toHaveAttribute('aria-hidden', 'true');
        expect(picture).toHaveTextContent('');
    });
});
