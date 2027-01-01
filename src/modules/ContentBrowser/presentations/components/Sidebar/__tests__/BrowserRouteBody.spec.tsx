import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { BrowserRouteBody, BrowserRouteFooter } from '../BrowserRouteBody';

describe('BrowserRouteBody', () => {
    it('owns the card gap and adds no inset of its own', () => {
        render(
            <BrowserRouteBody>
                <span>Card</span>
            </BrowserRouteBody>
        );

        const body = screen.getByTestId('browser-route-body');
        expect(body).toContainElement(screen.getByText('Card'));
        expect(body).toHaveClass('gap-1.5');
        expect(body).not.toHaveClass('pb-4');
        expect(body).not.toHaveClass('px-1.5');
        expect(body).not.toHaveClass('pt-1.5');
    });

    it('adds no route animation', () => {
        const { container } = render(
            <BrowserRouteBody>
                <span>Card</span>
                <BrowserRouteFooter>
                    <span>Footer</span>
                </BrowserRouteFooter>
            </BrowserRouteBody>
        );

        expect(container.querySelectorAll('[class*="animate-in"]')).toHaveLength(0);
    });
});

describe('BrowserRouteFooter', () => {
    it('sets its children off with the space of a titled group and no rule', () => {
        render(
            <BrowserRouteFooter>
                <span>Footer</span>
            </BrowserRouteFooter>
        );

        const footer = screen.getByText('Footer').parentElement;
        expect(footer).toHaveClass('pt-[11px]');
        expect(footer?.className).not.toContain('border');
    });

    it('bleeds only the footer variant that asks for it', () => {
        const { unmount } = render(
            <BrowserRouteFooter>
                <span>Default footer</span>
            </BrowserRouteFooter>
        );
        expect(screen.getByText('Default footer').parentElement).not.toHaveClass('-mr-0.5');
        unmount();

        render(
            <BrowserRouteFooter bleedRight>
                <span>Bleeding footer</span>
            </BrowserRouteFooter>
        );
        expect(screen.getByText('Bleeding footer').parentElement).toHaveClass('-mr-0.5');
    });
});
