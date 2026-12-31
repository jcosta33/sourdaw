import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { NOTICE_LAYER } from '#/infra/dialogService/dialogServiceLayer';

import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from '../tooltip';

vi.unmock('#/components/ui/tooltip');

const layerOf = (classes: string): number => Number(/(?:^| )z-\[?(\d+)\]?(?: |$)/.exec(classes)?.[1]);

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

    it('describes its trigger while open and draws no arrow', () => {
        render(
            <TooltipProvider delayDuration={0}>
                <Tooltip open>
                    <TooltipTrigger>Target</TooltipTrigger>
                    <TooltipContent>Tooltip copy</TooltipContent>
                </Tooltip>
            </TooltipProvider>
        );

        expect(screen.getByRole('button', { name: 'Target' })).toHaveAccessibleDescription('Tooltip copy');
        const content = document.querySelector('[data-slot="tooltip-content"]');
        expect(content).toBeInTheDocument();
        expect(content?.querySelector('svg')).toBeNull();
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

    it('lets its text fill a box that is only as wide as it needs, up to the cap', () => {
        render(
            <TooltipProvider delayDuration={0}>
                <Tooltip open>
                    <TooltipTrigger>Target</TooltipTrigger>
                    <TooltipContent>Tooltip copy</TooltipContent>
                </Tooltip>
            </TooltipProvider>
        );
        const content = document.querySelector('[data-slot="tooltip-content"]');
        expect(content).not.toHaveClass('text-balance');
        expect(content).toHaveClass('w-fit', 'max-w-60');
    });

    // The notices stand on the highest layer the app draws.
    it('paints above the highest layer the app draws', () => {
        render(
            <TooltipProvider delayDuration={0}>
                <Tooltip open>
                    <TooltipTrigger>Target</TooltipTrigger>
                    <TooltipContent>Tooltip copy</TooltipContent>
                </Tooltip>
            </TooltipProvider>
        );
        const content = document.querySelector('[data-slot="tooltip-content"]');

        expect(layerOf(content?.className ?? '')).toBeGreaterThan(layerOf(NOTICE_LAYER));
    });
});
