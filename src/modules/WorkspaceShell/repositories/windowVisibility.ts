import { logger } from '#/infra/logger/appLogger';
import { desktopWindowControls, isDesktopRuntime } from '#/utils/desktopBridge';
import { markDesktopWindowVisibilityPending, setDesktopWindowHidden } from '#/utils/DOM/windowVisibility';

/**
 * Feed the desktop window's hidden state into the shared display answer.
 *
 * The current state is read as well as watched: a reload while the window is
 * hidden sees no transition event, and the displays must not start drawing
 * until the window is shown again. A transition that arrives before the read
 * settles is newer than that read, so it wins.
 *
 * A failed read leaves the gate closed; the warning names the failure, and a
 * later transition reports the next state.
 */
export function observeDesktopWindowVisibility(): () => void {
    if (!isDesktopRuntime()) {
        return () => {};
    }

    markDesktopWindowVisibilityPending();
    const controls = desktopWindowControls();
    let active = true;
    let sawTransition = false;
    function report(hidden: boolean): void {
        if (active) {
            setDesktopWindowHidden(hidden);
        }
    }
    function reportTransition(hidden: boolean): void {
        sawTransition = true;
        report(hidden);
    }
    const unlisten = controls.listenHidden(reportTransition);
    void controls.isHidden().then(
        (hidden) => {
            if (!sawTransition) {
                report(hidden);
            }
            return undefined;
        },
        (error: unknown) => {
            logger.warn('Could not read whether the desktop window is hidden:', error);
            return undefined;
        }
    );

    return () => {
        active = false;
        unlisten();
    };
}
