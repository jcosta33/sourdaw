import { useEffect, useState } from 'react';

import { windowChromeControls } from '../../useCases/windowChrome';

/**
 * Whether the window is in native full screen, where the system hides the overlaid window buttons.
 * Only the overlay chrome asks the shell; everywhere else the answer stays false.
 */
export function useWindowFullScreen(): boolean {
    const [fullScreen, setFullScreen] = useState(false);

    useEffect(() => {
        const controls = windowChromeControls();
        if (!controls.windowControlsOverlay) {
            return undefined;
        }
        let active = true;
        const unlisten = controls.listenFullScreen(setFullScreen);
        void controls.isFullScreen().then((value) => {
            if (active) {
                setFullScreen(value);
            }
        });
        return () => {
            active = false;
            unlisten();
        };
    }, []);

    return fullScreen;
}
