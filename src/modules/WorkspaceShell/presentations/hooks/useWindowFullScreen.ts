import { useEffect, useState } from 'react';

import { logger } from '#/infra/logger/appLogger';

import { windowChromeControls } from '../../useCases/windowChrome';

/**
 * Whether the window is in native full screen, where the system hides the overlaid window buttons.
 * Only the overlay chrome asks the shell; everywhere else the answer stays false.
 *
 * The current state is read as well as watched, since a reload in full screen sees no transition. A
 * transition that arrives before the read settles is newer than that read, so it wins.
 */
export function useWindowFullScreen(): boolean {
    const [fullScreen, setFullScreen] = useState(false);

    useEffect(() => {
        const controls = windowChromeControls();
        if (!controls.windowControlsOverlay) {
            return undefined;
        }
        let active = true;
        let sawTransition = false;
        const unlisten = controls.listenFullScreen((value) => {
            sawTransition = true;
            setFullScreen(value);
        });
        void controls.isFullScreen().then(
            (value) => {
                if (active && !sawTransition) {
                    setFullScreen(value);
                }
                return undefined;
            },
            (error: unknown) => {
                logger.warn('Could not read whether the desktop window is full screen:', error);
                return undefined;
            }
        );
        return () => {
            active = false;
            unlisten();
        };
    }, []);

    return fullScreen;
}
