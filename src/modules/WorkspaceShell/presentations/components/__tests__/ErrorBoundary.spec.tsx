import { type ReactElement } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { ErrorBoundary } from '../ErrorBoundary';

let shouldThrow = true;

const MaybeThrow = (): ReactElement => {
    if (shouldThrow) {
        throw new Error('unit-test failure');
    }
    return <span>recovered</span>;
};

describe('ErrorBoundary', () => {
    beforeEach(() => {
        shouldThrow = true;
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('should render children when there is no error', () => {
        render(
            <ErrorBoundary>
                <span>ok</span>
            </ErrorBoundary>
        );
        expect(screen.getByText('ok')).toBeInTheDocument();
    });

    it('should render fallback and recover on Try Again when child stops throwing', () => {
        render(
            <ErrorBoundary>
                <MaybeThrow />
            </ErrorBoundary>
        );
        expect(screen.getByText('Something went wrong')).toBeInTheDocument();
        expect(screen.getByText('unit-test failure')).toBeInTheDocument();
        shouldThrow = false;
        fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
        expect(screen.getByText('recovered')).toBeInTheDocument();
    });

    // The boundary wraps every device panel inside a height-constrained container.
    // A viewport-tall fallback there clips Try Again / Reload App out of the panel.
    it('sizes the fallback to the container, not the viewport, in the inline variant', () => {
        render(
            <div style={{ height: '300px' }}>
                <ErrorBoundary variant="inline">
                    <MaybeThrow />
                </ErrorBoundary>
            </div>
        );

        const fallback = screen.getByText('Something went wrong').parentElement;
        expect(screen.getByRole('heading', { name: 'Something went wrong' })).toHaveClass('text-text-name');
        expect(fallback?.style.height).toBe('100%');
        expect(screen.getByRole('button', { name: 'Try Again' })).toHaveAttribute('data-size', 'default');
        expect(screen.getByRole('button', { name: 'Reload App' })).toHaveAttribute('data-size', 'default');
        expect(screen.queryByRole('img', { name: 'Sourdaw logo' })).not.toBeInTheDocument();
    });

    // Some panels lie over the tracks, so a fallback that let them show through would be unreadable.
    it('gives the inline fallback an opaque ground', () => {
        render(
            <ErrorBoundary variant="inline">
                <MaybeThrow />
            </ErrorBoundary>
        );

        const fallback = screen.getByText('Something went wrong').parentElement;
        expect(fallback).toHaveProperty('style.backgroundColor', 'var(--color-background)');
    });

    it('sizes the fallback to the viewport by default', () => {
        const { container } = render(
            <ErrorBoundary>
                <MaybeThrow />
            </ErrorBoundary>
        );

        expect(container.firstElementChild).toHaveProperty('style.height', '100vh');
    });

    it('says what to do above the message and offers both ways out on the page', () => {
        render(
            <ErrorBoundary titleStrip={<div data-testid="title-strip" />}>
                <MaybeThrow />
            </ErrorBoundary>
        );

        const advice = screen.getByText(
            "Sourdaw hit a problem it couldn't recover from. Try again, or reload the app."
        );
        expect(advice.compareDocumentPosition(screen.getByText('unit-test failure'))).toBe(
            Node.DOCUMENT_POSITION_FOLLOWING
        );
        expect(screen.getByRole('button', { name: 'Try Again' })).toHaveAttribute('data-size', 'lg');
        expect(screen.getByRole('button', { name: 'Reload App' })).toHaveAttribute('data-size', 'lg');
        expect(screen.getByRole('img', { name: 'Sourdaw logo' })).toBeInTheDocument();
        expect(screen.getByTestId('title-strip')).toBeInTheDocument();
    });
});
