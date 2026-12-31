import { type ComponentProps } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { describe, it, expect, vi } from 'vitest';

import { NOTICE_LAYER } from '#/infra/dialogService/dialogServiceLayer';

import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from '../tooltip';

vi.unmock('#/components/ui/tooltip');

const layerOf = (classes: string): number => Number(/(?:^| )z-\[?(\d+)\]?(?: |$)/.exec(classes)?.[1]);

// The primitive's placement does not reach the DOM, so the drawn content carries what it was asked for.
vi.mock('radix-ui', async (importOriginal) => {
    const actual = await importOriginal<typeof import('radix-ui')>();
    const Content = (props: ComponentProps<typeof actual.Tooltip.Content>) => (
        <actual.Tooltip.Content data-asked-side={props.side} data-asked-offset={props.sideOffset} {...props} />
    );

    return { ...actual, Tooltip: { ...actual.Tooltip, Content } };
});

/** A 58px bar from 50 to 108, and a key of the given height centred in it. */
const placeKeyInBar = (key: HTMLElement, keyHeight: number): void => {
    const bar = screen.getByTestId('bar');
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 50, 800, 58));
    vi.spyOn(key, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 79 - keyHeight / 2, 32, keyHeight));
};

const drawnContent = (): Element | null => document.querySelector('[data-slot="tooltip-content"]');

const Key = ({ name }: { name: string }) => (
    <Tooltip>
        <TooltipTrigger>{name}</TooltipTrigger>
        <TooltipContent>{name} hint</TooltipContent>
    </Tooltip>
);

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

    it.each([
        { keyHeight: 36, offset: '15' },
        { keyHeight: 26, offset: '20' },
    ])('hangs 4px under a bar that asks for it, from a $keyHeight px key', ({ keyHeight, offset }) => {
        render(
            <TooltipProvider delayDuration={0}>
                <div data-tooltips-below data-testid="bar">
                    <Key name="Stop" />
                </div>
            </TooltipProvider>
        );
        const key = screen.getByRole('button', { name: 'Stop' });
        placeKeyInBar(key, keyHeight);

        act(() => {
            key.focus();
        });

        expect(drawnContent()).toHaveAttribute('data-asked-side', 'bottom');
        expect(drawnContent()).toHaveAttribute('data-asked-offset', offset);
    });

    it('hangs under the bar when the pointer opens it', async () => {
        render(
            <TooltipProvider delayDuration={0}>
                <div data-tooltips-below data-testid="bar">
                    <Key name="Stop" />
                </div>
            </TooltipProvider>
        );
        const key = screen.getByRole('button', { name: 'Stop' });
        placeKeyInBar(key, 36);

        fireEvent.pointerEnter(key);
        fireEvent.pointerMove(key);
        await screen.findByRole('tooltip');

        expect(drawnContent()).toHaveAttribute('data-asked-side', 'bottom');
        expect(drawnContent()).toHaveAttribute('data-asked-offset', '15');
    });

    it('keeps the usual place for a key that the bar renders outside itself', () => {
        render(
            <TooltipProvider delayDuration={0}>
                <div data-tooltips-below data-testid="bar">
                    {createPortal(<Key name="Tap" />, document.body)}
                </div>
            </TooltipProvider>
        );
        const key = screen.getByRole('button', { name: 'Tap' });
        placeKeyInBar(key, 26);

        act(() => {
            key.focus();
        });

        expect(drawnContent()).not.toHaveAttribute('data-asked-side');
        expect(drawnContent()).toHaveAttribute('data-asked-offset', '6');
    });

    it("leaves a caller's side, offset and trigger handlers alone outside such a bar", () => {
        const onPointerEnter = vi.fn<() => void>();
        const onFocus = vi.fn<() => void>();
        render(
            <TooltipProvider delayDuration={0}>
                <Tooltip>
                    <TooltipTrigger onPointerEnter={onPointerEnter} onFocus={onFocus}>
                        Tap
                    </TooltipTrigger>
                    <TooltipContent side="right" sideOffset={9}>
                        Tap hint
                    </TooltipContent>
                </Tooltip>
            </TooltipProvider>
        );
        const key = screen.getByRole('button', { name: 'Tap' });

        fireEvent.pointerEnter(key);
        act(() => {
            key.focus();
        });

        expect(onPointerEnter).toHaveBeenCalledOnce();
        expect(onFocus).toHaveBeenCalledOnce();
        expect(drawnContent()).toHaveAttribute('data-asked-side', 'right');
        expect(drawnContent()).toHaveAttribute('data-asked-offset', '9');
    });
});
