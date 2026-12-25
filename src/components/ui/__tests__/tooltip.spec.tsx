import { render } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from '../tooltip';

vi.unmock('#/components/ui/tooltip');

describe('Tooltip', () => {
    it('should show tooltip content when open', () => {
        render(
            <TooltipProvider delayDuration={0}>
                <Tooltip open>
                    <TooltipTrigger>Target</TooltipTrigger>
                    <TooltipContent>Tooltip copy</TooltipContent>
                </Tooltip>
            </TooltipProvider>
        );
        expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent('Tooltip copy');
    });

    it('caps the default width at 240px so wrapped text does not stretch the box', () => {
        render(
            <TooltipProvider delayDuration={0}>
                <Tooltip open>
                    <TooltipTrigger>Target</TooltipTrigger>
                    <TooltipContent>Tooltip copy</TooltipContent>
                </Tooltip>
            </TooltipProvider>
        );
        expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveClass('max-w-60');
    });

    it('lets a caller width replace the default cap', () => {
        render(
            <TooltipProvider delayDuration={0}>
                <Tooltip open>
                    <TooltipTrigger>Target</TooltipTrigger>
                    <TooltipContent className="max-w-72">Tooltip copy</TooltipContent>
                </Tooltip>
            </TooltipProvider>
        );
        const content = document.querySelector('[data-slot="tooltip-content"]');
        expect(content).toHaveClass('max-w-72');
        expect(content).not.toHaveClass('max-w-60');
    });
});
