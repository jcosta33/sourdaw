import { DawDeferredSlot } from '#/components/daw/DawDeferredSlot';
import { DawFailureScreen } from '#/components/daw/DawFailureScreen';
import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';

type DesktopStartupErrorProps = {
    onReload: () => void;
    message?: string;
};

// This screen is in the first chunk and may be reporting that the app did not load, so the code that draws the window
// buttons is never imported statically.
const loadWindowButtonStrip = async () => {
    const [{ UnlitTitleStrip }, { windowChromeControls }] = await Promise.all([
        import('#/modules/WorkspaceShell/presentations/views'),
        import('#/modules/WorkspaceShell/useCases'),
    ]);

    return windowChromeControls().frameless ? <UnlitTitleStrip /> : null;
};

const reportWindowButtonsMissing = (error: unknown): void => {
    logger.warn('The window buttons did not load', error);
};

/** The desktop connection may be what failed, so the strip that moves the window is judged from the user agent. */
const titleStripFor = (userAgent: string) => {
    if (!userAgent.includes('Electron/') || userAgent.includes('Windows')) {
        return null;
    }

    const bareStrip = <div data-title-strip className="desktop-titlebar-region--frameless h-7 shrink-0" />;
    if (!userAgent.includes('Linux')) {
        return bareStrip;
    }

    return (
        <DawDeferredSlot load={loadWindowButtonStrip} fallback={bareStrip} onLoadError={reportWindowButtonsMissing} />
    );
};

export function DesktopStartupError({
    onReload,
    message = 'The desktop connection did not load. Reload Sourdaw to try starting it again.',
}: DesktopStartupErrorProps) {
    return (
        <main className="h-screen w-screen">
            <DawFailureScreen
                title="Sourdaw could not start"
                titleId="desktop-startup-error-title"
                note={message}
                role="alert"
                titleStrip={titleStripFor(navigator.userAgent)}
                actions={
                    <Button variant="primary" size="lg" type="button" onClick={onReload}>
                        Reload Sourdaw
                    </Button>
                }
            />
        </main>
    );
}
