import { useEffect, useState, type ReactElement } from 'react';

import { DawFailureScreen } from '#/components/daw/DawFailureScreen';
import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';

type DesktopStartupErrorProps = {
    onReload: () => void;
    message?: string;
};

// This screen is in the first chunk and may be reporting that the app did not load, so the code that draws the window
// buttons is never imported statically.
const loadWindowButtonStrip = async (): Promise<ReactElement | null> => {
    const [{ UnlitTitleStrip }, { windowChromeControls }] = await Promise.all([
        import('#/modules/WorkspaceShell/presentations/views'),
        import('#/modules/WorkspaceShell/useCases'),
    ]);

    return windowChromeControls().frameless ? <UnlitTitleStrip /> : null;
};

/** The strip with the frameless build's own window buttons; null while it loads and wherever it has no place. */
const useWindowButtonStrip = (mayNeedButtons: boolean): ReactElement | null => {
    const [strip, setStrip] = useState<ReactElement | null>(null);

    useEffect(() => {
        if (!mayNeedButtons) {
            return undefined;
        }

        let isMounted = true;
        void loadWindowButtonStrip()
            .then((loaded) => {
                if (isMounted) {
                    setStrip(loaded);
                }
                return loaded;
            })
            .catch((error: unknown) => {
                logger.warn('The window buttons did not load', error);
            });

        return () => {
            isMounted = false;
        };
    }, [mayNeedButtons]);

    return strip;
};

export function DesktopStartupError({
    onReload,
    message = 'The desktop connection did not load. Reload Sourdaw to try starting it again.',
}: DesktopStartupErrorProps) {
    // The desktop connection may be what failed, so the strip that moves the window is judged from the user agent.
    const { userAgent } = navigator;
    const isDesktopApp = userAgent.includes('Electron/');
    const needsTitleStrip = isDesktopApp && !userAgent.includes('Windows');
    const windowButtonStrip = useWindowButtonStrip(isDesktopApp && userAgent.includes('Linux'));
    const bareStrip = <div data-title-strip className="desktop-titlebar-region--frameless h-7 shrink-0" />;

    return (
        <main className="h-screen w-screen">
            <DawFailureScreen
                title="Sourdaw could not start"
                titleId="desktop-startup-error-title"
                note={message}
                role="alert"
                titleStrip={needsTitleStrip ? (windowButtonStrip ?? bareStrip) : null}
                actions={
                    <Button variant="primary" type="button" onClick={onReload}>
                        Reload Sourdaw
                    </Button>
                }
            />
        </main>
    );
}
