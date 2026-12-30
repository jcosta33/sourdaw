import { DawFailureScreen } from '#/components/daw/DawFailureScreen';
import { Button } from '#/components/ui/button';

type DesktopStartupErrorProps = {
    onReload: () => void;
    message?: string;
};

export function DesktopStartupError({
    onReload,
    message = 'The desktop connection did not load. Reload Sourdaw to try starting it again.',
}: DesktopStartupErrorProps) {
    // The desktop connection may be what failed, so the strip that moves the window is judged from the user agent.
    const { userAgent } = navigator;
    const needsTitleStrip = userAgent.includes('Electron/') && !userAgent.includes('Windows');

    return (
        <main className="h-screen w-screen">
            <DawFailureScreen
                title="Sourdaw could not start"
                titleId="desktop-startup-error-title"
                note={message}
                role="alert"
                titleStrip={
                    needsTitleStrip ? (
                        <div data-title-strip className="desktop-titlebar-region--frameless h-7 shrink-0" />
                    ) : null
                }
                actions={
                    <Button variant="primary" type="button" onClick={onReload}>
                        Reload Sourdaw
                    </Button>
                }
            />
        </main>
    );
}
