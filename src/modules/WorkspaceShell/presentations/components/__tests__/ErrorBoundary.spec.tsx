import { type ReactElement, useState } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Dialog, DialogContent, DialogTitle } from '#/components/ui/dialog';
import { logger } from '#/infra/logger/appLogger';

import { ErrorBoundary } from '../ErrorBoundary';

let shouldThrow = true;

const MaybeThrow = (): ReactElement => {
    if (shouldThrow) {
        throw new Error('unit-test failure');
    }
    return <span>recovered</span>;
};

const DialogBoundaryHarness = ({ onClose }: { onClose: () => void }): ReactElement => {
    const [open, setOpen] = useState(false);

    return (
        <div>
            <button type="button" onClick={() => setOpen(true)}>
                Open Dialog
            </button>
            {open ? (
                <ErrorBoundary
                    variant="dialog"
                    title="The branch window couldn't be shown."
                    description="Your project is not affected."
                    onClose={() => {
                        onClose();
                        setOpen(false);
                    }}
                >
                    <MaybeThrow />
                </ErrorBoundary>
            ) : null}
        </div>
    );
};

describe('ErrorBoundary', () => {
    beforeEach(() => {
        shouldThrow = true;
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('should render children when there is no error', () => {
        render(
            <ErrorBoundary variant="page">
                <span>ok</span>
            </ErrorBoundary>
        );
        expect(screen.getByText('ok')).toBeInTheDocument();
    });

    it('should render fallback and recover on Try Again when child stops throwing', () => {
        render(
            <ErrorBoundary variant="page">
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

    it('sizes the fallback to the viewport in the page variant', () => {
        const { container } = render(
            <ErrorBoundary variant="page">
                <MaybeThrow />
            </ErrorBoundary>
        );

        expect(container.firstElementChild).toHaveProperty('style.height', '100vh');
    });

    it('says what to do above the message and offers both ways out on the page', () => {
        render(
            <ErrorBoundary variant="page" titleStrip={<div data-testid="title-strip" />}>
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

    it('renders children when there is no error in the dialog variant', () => {
        render(
            <ErrorBoundary
                variant="dialog"
                title="The branch window couldn't be shown."
                description="Your project is not affected."
                onClose={vi.fn()}
            >
                <span>ok</span>
            </ErrorBoundary>
        );

        expect(screen.getByText('ok')).toBeInTheDocument();
    });

    it('renders a modal fallback dialog without whole-app reload chrome in the dialog variant', () => {
        render(
            <ErrorBoundary
                variant="dialog"
                title="The branch window couldn't be shown."
                description="Your project is not affected."
                onClose={vi.fn()}
            >
                <MaybeThrow />
            </ErrorBoundary>
        );

        const dialog = screen.getByRole('dialog', { name: "The branch window couldn't be shown." });
        expect(dialog).toHaveAttribute('aria-modal', 'true');
        expect(dialog).toHaveAccessibleDescription('Your project is not affected.');
        expect(screen.getByText('unit-test failure')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Try Again' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Reload App' })).not.toBeInTheDocument();
        expect(screen.queryByRole('img', { name: 'Sourdaw logo' })).not.toBeInTheDocument();
        expect(document.querySelector('[style*="100vh"]')).not.toBeInTheDocument();
    });

    it('logs the error and error info in the dialog variant', () => {
        render(
            <ErrorBoundary
                variant="dialog"
                title="The branch window couldn't be shown."
                description="Your project is not affected."
                onClose={vi.fn()}
            >
                <MaybeThrow />
            </ErrorBoundary>
        );

        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ message: 'unit-test failure' }));
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith('ErrorBoundary error info:', expect.any(Object));
    });

    it('calls onClose and returns focus to the opener when Close is clicked', async () => {
        const onClose = vi.fn();
        render(<DialogBoundaryHarness onClose={onClose} />);

        const opener = screen.getByRole('button', { name: 'Open Dialog' });
        opener.focus();
        fireEvent.click(opener);

        expect(screen.getByRole('dialog', { name: "The branch window couldn't be shown." })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Close' }));

        expect(onClose).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('dialog', { name: "The branch window couldn't be shown." })).not.toBeInTheDocument();
        await waitFor(() => expect(opener).toHaveFocus());
    });

    it('calls onClose and returns focus to the opener when Escape is pressed', async () => {
        const onClose = vi.fn();
        render(<DialogBoundaryHarness onClose={onClose} />);

        const opener = screen.getByRole('button', { name: 'Open Dialog' });
        opener.focus();
        fireEvent.click(opener);

        const dialog = screen.getByRole('dialog', { name: "The branch window couldn't be shown." });
        fireEvent.keyDown(dialog, { key: 'Escape' });

        expect(onClose).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('dialog', { name: "The branch window couldn't be shown." })).not.toBeInTheDocument();
        await waitFor(() => expect(opener).toHaveFocus());
    });

    it('recovers on Try Again without stealing focus from a recovered child dialog', () => {
        vi.useFakeTimers();

        const RecoveringChild = (): ReactElement => {
            if (shouldThrow) {
                throw new Error('unit-test failure');
            }
            return (
                <Dialog open onOpenChange={vi.fn()}>
                    <DialogContent showCloseButton={false} aria-describedby={undefined}>
                        <DialogTitle>Recovered</DialogTitle>
                        <button type="button">Recovered Action</button>
                    </DialogContent>
                </Dialog>
            );
        };

        const RecoveringHarness = (): ReactElement => {
            const [open, setOpen] = useState(false);

            return (
                <div>
                    <button type="button" onClick={() => setOpen(true)}>
                        Open Dialog
                    </button>
                    {open ? (
                        <ErrorBoundary
                            variant="dialog"
                            title="The branch window couldn't be shown."
                            description="Your project is not affected."
                            onClose={() => setOpen(false)}
                        >
                            <RecoveringChild />
                        </ErrorBoundary>
                    ) : null}
                </div>
            );
        };

        render(<RecoveringHarness />);

        const opener = screen.getByRole('button', { name: 'Open Dialog' });
        opener.focus();
        fireEvent.click(opener);

        expect(screen.getByRole('dialog', { name: "The branch window couldn't be shown." })).toBeInTheDocument();

        shouldThrow = false;
        fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));

        const recoveredAction = screen.getByRole('button', { name: 'Recovered Action' });
        expect(recoveredAction).toHaveFocus();

        act(() => {
            vi.runOnlyPendingTimers();
        });

        expect(recoveredAction).toHaveFocus();
    });

    it('keeps the fallback dialog visible on Try Again when the child keeps throwing and returns focus on Close', async () => {
        const onClose = vi.fn();
        render(<DialogBoundaryHarness onClose={onClose} />);

        const opener = screen.getByRole('button', { name: 'Open Dialog' });
        opener.focus();
        fireEvent.click(opener);

        expect(logger.error).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));

        expect(screen.getByRole('dialog', { name: "The branch window couldn't be shown." })).toBeInTheDocument();
        expect(screen.getByText('unit-test failure')).toBeInTheDocument();
        expect(logger.error).toHaveBeenCalledTimes(2);

        fireEvent.click(screen.getByRole('button', { name: 'Close' }));

        expect(onClose).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(opener).toHaveFocus());
    });
});
