import { Component, type ReactNode } from 'react';

import { DawFailureScreen } from '#/components/daw/DawFailureScreen';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '#/components/ui/dialog';
import { logger } from '#/infra/logger/appLogger';

/**
 * `page` fills the viewport — correct when the boundary is the app root.
 * `inline` fills whatever height-constrained container it was dropped into, which is
 * what every device-panel call site needs: a viewport-tall fallback inside a ~300px
 * panel pushes "Try Again" and "Reload App" out of view, clipping the recovery path
 * the boundary exists to provide.
 * `dialog` presents a contained modal fallback over the live workspace with retry and
 * close actions when a lazily opened dialog crashes during render.
 */
type Props =
    | { children: ReactNode; variant: 'page'; titleStrip?: ReactNode }
    | { children: ReactNode; variant: 'inline' }
    | { children: ReactNode; variant: 'dialog'; title: string; description: string; onClose: () => void };

type State = { hasError: boolean; error: Error | null };

// The height, and the panel fallback's opaque ground, are inline styles rather than Tailwind classes so they are
// observable DOM properties: jsdom compiles no Tailwind, so a class would be untestable — and asserting on class
// strings is disallowed anyway.
const FALLBACK_HEIGHT: Record<'page' | 'inline', string> = {
    page: '100vh',
    inline: '100%',
};

const TITLE = 'Something went wrong';

export class ErrorBoundary extends Component<Props, State> {
    state: State = { hasError: false, error: null };
    private focusReturnGuard = { suppress: false };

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
        if (this.props.variant === 'dialog') {
            return this.renderDialogFailure(message, this.props.title, this.props.description);
        }
        return this.renderPageFailure(message, this.props.titleStrip);
    }

    private readonly tryAgain = (): void => {
        // Radix FocusScope restores focus via setTimeout(0) on unmount; suppress it
        // when retrying so the exiting fallback cannot steal focus from a recovered dialog.
        const exitingGuard = this.focusReturnGuard;
        exitingGuard.suppress = true;
        this.focusReturnGuard = { suppress: false };
        this.setState({ hasError: false, error: null }, () => {
            this.clearSuppressIfStillErrored(exitingGuard);
        });
    };

    private clearSuppressIfStillErrored(exitingGuard: { suppress: boolean }): void {
        if (this.state.hasError) {
            exitingGuard.suppress = false;
        }
    }

    private readonly close = (): void => {
        if (this.props.variant === 'dialog') {
            this.props.onClose();
        }
    };

    private readonly reloadApp = (): void => {
        window.location.reload();
    };

    private renderPageFailure(message: string, titleStrip?: ReactNode): ReactNode {
        return (
            <div style={{ height: FALLBACK_HEIGHT.page }}>
                <DawFailureScreen
                    title={TITLE}
                    titleId="app-failure-title"
                    intro="Sourdaw hit a problem it couldn't recover from. Try again, or reload the app."
                    detail={message}
                    titleStrip={titleStrip}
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

    private renderDialogFailure(message: string, title: string, description: string): ReactNode {
        const focusReturnGuard = this.focusReturnGuard;
        return (
            <Dialog
                open
                onOpenChange={(open) => {
                    if (!open) {
                        this.close();
                    }
                }}
            >
                <DialogContent
                    aria-modal="true"
                    showCloseButton={false}
                    className="w-full max-w-sm grid-rows-[auto_minmax(3rem,1fr)_auto] gap-4 overflow-y-auto sm:max-w-sm"
                    onCloseAutoFocus={(event) => {
                        if (focusReturnGuard.suppress) {
                            event.preventDefault();
                        }
                    }}
                >
                    <DialogHeader>
                        <DialogTitle className="text-sm text-text-primary">{title}</DialogTitle>
                        <DialogDescription className="text-xs text-text-secondary">{description}</DialogDescription>
                    </DialogHeader>
                    <p className="daw-recess min-h-0 max-h-36 overflow-y-auto rounded-md px-3 py-2 text-xs text-text-secondary select-text wrap-anywhere forced-colors:border">
                        {message}
                    </p>
                    <DialogFooter>
                        <Button type="button" onClick={this.tryAgain}>
                            Try Again
                        </Button>
                        <Button variant="primary" type="button" onClick={this.close}>
                            Close
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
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
