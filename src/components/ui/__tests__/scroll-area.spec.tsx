import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { ScrollArea } from '../scroll-area';

describe('ScrollArea', () => {
    it('should render viewport with children', () => {
        render(
            <ScrollArea className="h-40">
                <p>Scrollable content</p>
            </ScrollArea>
        );
        expect(screen.getByText('Scrollable content')).toBeInTheDocument();
        expect(document.querySelector('[data-slot="scroll-area"]')).toBeInTheDocument();
        expect(document.querySelector('[data-slot="scroll-area-viewport"]')).toBeInTheDocument();
    });

    it('keeps a visible focus outline for the viewport under forced colours', () => {
        render(
            <ScrollArea className="h-40">
                <p>Scrollable content</p>
            </ScrollArea>
        );
        const viewport = document.querySelector('[data-slot="scroll-area-viewport"]');

        expect(viewport).toHaveClass(
            'outline-none',
            'forced-colors:focus-visible:outline-solid',
            'forced-colors:focus-visible:outline-2',
            'forced-colors:focus-visible:-outline-offset-2',
            'forced-colors:focus-visible:outline-[CanvasText]'
        );
    });
});
