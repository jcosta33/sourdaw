import { Component, type ComponentType, type ReactElement, type ReactNode } from 'react';

import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';

import { PresenceOverlayHost } from '../PresenceOverlayHost';

type PresenceOverlayProps = {
    beatToX: (beat: number) => number;
    trackIdToCenterY: (trackId: string) => number | null;
};

const loadPresenceOverlay = vi.hoisted(() => vi.fn<() => Promise<ComponentType<PresenceOverlayProps>>>());

vi.mock('../loadPresenceOverlay', () => ({ loadPresenceOverlay }));

const beatToX = (beat: number): number => beat * 10 - 5;
const trackIdToCenterY = (trackId: string): number | null => (trackId === 'track-1' ? 37 : null);

const readObservedProps = (): PresenceOverlayProps | undefined =>
    (globalThis as { __presenceHostProps?: PresenceOverlayProps }).__presenceHostProps;

const PresenceOverlay = (props: PresenceOverlayProps): ReactElement => {
    (globalThis as { __presenceHostProps?: PresenceOverlayProps }).__presenceHostProps = props;
    return (
        <div data-testid="presence-overlay">
            {props.beatToX(2)}:{props.trackIdToCenterY('track-1')}
        </div>
    );
};

class TestErrorBoundary extends Component<{ children: ReactNode }, { message: string | null }> {
    state: { message: string | null } = { message: null };

    static getDerivedStateFromError(error: unknown): { message: string | null } {
        return { message: error instanceof Error ? error.message : String(error) };
    }

    render(): ReactNode {
        if (this.state.message !== null) {
            return <div data-testid="error-boundary">{this.state.message}</div>;
        }
        return this.props.children;
    }
}

const renderHost = () => render(<PresenceOverlayHost beatToX={beatToX} trackIdToCenterY={trackIdToCenterY} />);

describe('PresenceOverlayHost', () => {
    beforeEach(() => {
        loadPresenceOverlay.mockReset();
        delete (globalThis as { __presenceHostProps?: PresenceOverlayProps }).__presenceHostProps;
        vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('renders nothing after a rejected load, logs it, and retries until the overlay loads', async () => {
        vi.useFakeTimers();
        const failure = new Error('Failed to fetch dynamically imported module');
        loadPresenceOverlay.mockRejectedValueOnce(failure).mockResolvedValueOnce(PresenceOverlay);

        const { container } = renderHost();
        await act(async () => {});

        expect(container).toBeEmptyDOMElement();
        expect(loadPresenceOverlay).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
            '[Arrangement] Could not load the presence overlay; retrying later',
            failure
        );

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1_000);
        });

        expect(loadPresenceOverlay).toHaveBeenCalledTimes(2);
        expect(screen.getByTestId('presence-overlay')).toHaveTextContent('15:37');
        expect(readObservedProps()?.beatToX).toBe(beatToX);
        expect(readObservedProps()?.trackIdToCenterY).toBe(trackIdToCenterY);
    });

    it('retries immediately when the browser comes back online and clears the pending backoff', async () => {
        vi.useFakeTimers();
        loadPresenceOverlay
            .mockRejectedValueOnce(new Error('Failed to fetch dynamically imported module'))
            .mockResolvedValueOnce(PresenceOverlay);

        renderHost();
        await act(async () => {});
        expect(loadPresenceOverlay).toHaveBeenCalledTimes(1);

        await act(async () => {
            window.dispatchEvent(new Event('online'));
        });

        expect(loadPresenceOverlay).toHaveBeenCalledTimes(2);
        expect(screen.getByTestId('presence-overlay')).toBeInTheDocument();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(loadPresenceOverlay).toHaveBeenCalledTimes(2);
    });

    it('backs off exponentially up to the retry cap while the import keeps failing', async () => {
        vi.useFakeTimers();
        loadPresenceOverlay.mockRejectedValue(new Error('Failed to fetch dynamically imported module'));

        renderHost();
        await act(async () => {});
        expect(loadPresenceOverlay).toHaveBeenCalledTimes(1);

        let attempts = 1;
        for (const delayMs of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(delayMs - 1);
            });
            expect(loadPresenceOverlay).toHaveBeenCalledTimes(attempts);

            await act(async () => {
                await vi.advanceTimersByTimeAsync(1);
            });
            attempts += 1;
            expect(loadPresenceOverlay).toHaveBeenCalledTimes(attempts);
        }
    });

    it('does not overlap retries in flight and ignores a late rejection after unmount', async () => {
        vi.useFakeTimers();
        let rejectLoad: (error: Error) => void = () => undefined;
        loadPresenceOverlay.mockImplementationOnce(
            () =>
                new Promise<ComponentType<PresenceOverlayProps>>((_resolve, reject) => {
                    rejectLoad = reject;
                })
        );

        const { unmount } = renderHost();
        expect(loadPresenceOverlay).toHaveBeenCalledTimes(1);

        await act(async () => {
            window.dispatchEvent(new Event('online'));
        });
        expect(loadPresenceOverlay).toHaveBeenCalledTimes(1);

        unmount();
        await act(async () => {
            rejectLoad(new Error('Failed to fetch dynamically imported module'));
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(120_000);
        });
        window.dispatchEvent(new Event('online'));
        await act(async () => {});

        expect(loadPresenceOverlay).toHaveBeenCalledTimes(1);
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('does not swallow an error thrown when the loaded overlay renders', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const FailingOverlay = (): ReactElement => {
            throw new Error('presence overlay render failed');
        };
        loadPresenceOverlay.mockResolvedValue(FailingOverlay);

        render(
            <TestErrorBoundary>
                <PresenceOverlayHost beatToX={beatToX} trackIdToCenterY={trackIdToCenterY} />
            </TestErrorBoundary>
        );
        await act(async () => {});

        expect(screen.getByTestId('error-boundary')).toHaveTextContent('presence overlay render failed');
    });
});
