import { render } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { TemplatePreviewThumb } from '../TemplatePreviewThumb';

describe('TemplatePreviewThumb', () => {
    it('draws a known template in its colour, with beat lines and its lanes', () => {
        const { container } = render(<TemplatePreviewThumb templateId="pop-song" format="template" />);

        const svg = container.querySelector('svg');
        expect(svg).toHaveAttribute('viewBox', '0 0 200 152');
        expect(svg).toHaveAttribute('preserveAspectRatio', 'none');
        expect(container.querySelectorAll('path').length).toBeGreaterThan(1);
        expect(container.innerHTML).toContain('--picture-colour: #8a417c');
    });

    it('draws a demo on the taller, wider picture', () => {
        const { container } = render(<TemplatePreviewThumb templateId="demo-glass-canopy" format="demo" />);

        expect(container.querySelector('svg')).toHaveAttribute('viewBox', '0 0 254 176');
    });

    it.each([
        [
            'template',
            'pop-song',
            'h-[calc(152px-var(--summary-third-line,0px)+var(--picture-growth,clamp(0px,(100dvh-900px)/3,72px)))]',
        ],
        [
            'demo',
            'demo-glass-canopy',
            'h-[calc(176px-var(--summary-third-line,0px)+var(--picture-growth,clamp(0px,(100dvh-900px)/3,72px)))]',
        ],
    ] as const)(
        'stands a %s picture at its drawn height, less a third summary line, plus the growth its screen gives',
        (format, templateId, height) => {
            const { container } = render(<TemplatePreviewThumb templateId={templateId} format={format} />);

            expect(container.firstElementChild).toHaveClass(height);
        }
    );

    it('draws only beat lines when the template has no picture', () => {
        const { container } = render(<TemplatePreviewThumb templateId="does-not-exist" format="template" />);

        expect(container.querySelectorAll('path')).toHaveLength(1);
        expect(container.innerHTML).not.toContain('--picture-colour: #');
    });

    it('draws the same picture for the same template every time', () => {
        const first = render(<TemplatePreviewThumb templateId="podcast" format="template" />);
        const second = render(<TemplatePreviewThumb templateId="podcast" format="template" />);

        expect(second.container.innerHTML).toBe(first.container.innerHTML);
    });

    it('is hidden from screen readers', () => {
        const { container } = render(<TemplatePreviewThumb templateId="pop-song" format="template" />);

        expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true');
    });

    it('keeps its lines visible in forced colours', () => {
        const { container } = render(<TemplatePreviewThumb templateId="pop-song" format="template" />);

        expect(container.firstElementChild).toHaveClass('forced-colors:text-[CanvasText]');
        expect(container.querySelector('path')).toHaveClass('forced-colors:stroke-[CanvasText]');
    });
});
