import { Component, type ReactNode } from 'react';

import { DawFailureScreen } from '#/components/daw/DawFailureScreen';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';

/**
 * `page` fills the viewport — correct when the boundary is the app root.
 * `inline` fills whatever height-constrained container it was dropped into, which is
 * what every device-panel call site needs: a viewport-tall fallback inside a ~300px
 * panel pushes "Try Again" and "Reload App" out of view, clipping the recovery path
 * the boundary exists to provide.
 */
type ErrorBoundaryVariant = 'page' | 'inline';

type Props = { children: ReactNode; variant?: ErrorBoundaryVariant; titleStrip?: ReactNode };
type State = { hasError: boolean; error: Error | null };

// The height, and the panel fallback's opaque ground, are inline styles rather than Tailwind classes so they are
// observable DOM properties: jsdom compiles no Tailwind, so a class would be untestable — and asserting on class
// strings is disallowed anyway.
const FALLBACK_HEIGHT: Record<ErrorBoundaryVariant, string> = {
    page: '100vh',
    inline: '100%',
};

const TITLE = 'Something went wrong';

export class ErrorBoundary extends Component<Props, State> {
    state: State = { hasError: false, error: null };

    static getDerivedStateFromError(error: Error): State {
        return { hasError: true, error };
    }

    componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
        logger.error(error);
        logger.warn('ErrorBoundary error info:', errorInfo);
    }

    render(): ReactNode {
        if (!this.state.hasError) {
            return this.props.children;
        }
        const message = this.state.error?.message ?? 'An unexpected error occurred.';
        if (this.props.variant === 'inline') {
            return this.renderInlineFailure(message);
        }
        return this.renderPageFailure(message);
    }

    private readonly tryAgain = (): void => {
        this.setState({ hasError: false, error: null });
    };

    private readonly reloadApp = (): void => {
        window.location.reload();
    };

    private renderPageFailure(message: string): ReactNode {
        return (
            <div style={{ height: FALLBACK_HEIGHT.page }}>
                <DawFailureScreen
                    title={TITLE}
                    titleId="app-failure-title"
                    intro="Sourdaw hit a problem it couldn't recover from. Try again, or reload the app."
                    detail={message}
                    titleStrip={this.props.titleStrip}
                    actions={
                        <>
                            <Button variant="primary" size="lg" type="button" onClick={this.tryAgain}>
                                Try Again
                            </Button>
                            <Button size="lg" type="button" onClick={this.reloadApp}>
                                Reload App
                            </Button>
                        </>
                    }
                />
            </div>
        );
    }

    private renderInlineFailure(message: string): ReactNode {
        return (
            <Stack
                align="center"
                justify="center"
                gap={2}
                className="overflow-auto p-3 text-center"
                style={{ height: FALLBACK_HEIGHT.inline, backgroundColor: 'var(--color-background)' }}
            >
                <h1 className="text-sm text-text-name">{TITLE}</h1>
                <p className="max-w-md text-xs text-text-secondary select-text wrap-anywhere">{message}</p>
                <Button type="button" onClick={this.tryAgain}>
                    Try Again
                </Button>
                <Button variant="ghost" type="button" onClick={this.reloadApp}>
                    Reload App
                </Button>
            </Stack>
        );
    }
}
