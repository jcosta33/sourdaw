import { isApprovedRendererTerminal } from './mainWindowTeardown.js';

import type { RendererSessionQuiesceOutcome } from './channels.js';
import type { createRendererSessionLifecycle } from './rendererSessionLifecycle.js';
import type { createRendererSessionQuiescer } from './rendererSessionQuiescer.js';
import type { QuitPreparationOutcome } from './shutdown.js';
import type { createWindowCloseCoordinator } from './windowCloseCoordinator.js';
import type { BrowserWindow } from 'electron';

type QuiesceApprovedMainWindowInput = {
    readonly getWindow: () => BrowserWindow | undefined;
    readonly getDestroyAfterEditorsDetach: () => ((force?: boolean) => Promise<boolean>) | undefined;
    readonly rendererSessionQuiescer: ReturnType<typeof createRendererSessionQuiescer>;
    readonly rendererSessionLifecycle: ReturnType<typeof createRendererSessionLifecycle>;
    readonly windowCloseCoordinator: ReturnType<typeof createWindowCloseCoordinator>;
    readonly clearCurrentWindow: () => void;
};

const quiescenceOutcome = (
    window: BrowserWindow,
    destroyed: boolean,
    rendererSessionLifecycle: ReturnType<typeof createRendererSessionLifecycle>
): QuitPreparationOutcome => {
    const quiesced = destroyed || window.isDestroyed();
    if (!quiesced) {
        rendererSessionLifecycle.cancelTeardown();
    }
    return quiesced ? 'success' : 'rejected';
};

const classifyRejectedQuiesce = (
    window: BrowserWindow,
    outcome: Exclude<RendererSessionQuiesceOutcome, 'success'>,
    {
        getWindow,
        rendererSessionQuiescer,
        rendererSessionLifecycle,
        windowCloseCoordinator,
    }: QuiesceApprovedMainWindowInput
): QuitPreparationOutcome => {
    if (outcome === 'terminal') {
        return 'terminal';
    }
    if (
        isApprovedRendererTerminal({
            owner: window,
            currentWindow: () => getWindow(),
            permitsClose: () => windowCloseCoordinator.permitsClose(),
        })
    ) {
        return 'success';
    }
    rendererSessionLifecycle.cancelTeardown();
    if (windowCloseCoordinator.permitsClose() && rendererSessionQuiescer.timedOut(window)) {
        return 'timed-out';
    }
    return 'rejected';
};

const destroyApprovedWindow = (
    window: BrowserWindow,
    windowCloseCoordinator: ReturnType<typeof createWindowCloseCoordinator>
): boolean => {
    if (!windowCloseCoordinator.permitsClose()) {
        return false;
    }
    window.hide();
    windowCloseCoordinator.markClosing();
    window.destroy();
    return true;
};

const forceDestroyIfPermitted = (
    window: BrowserWindow,
    windowCloseCoordinator: ReturnType<typeof createWindowCloseCoordinator>
): boolean => {
    try {
        if (!window.isDestroyed() && windowCloseCoordinator.permitsClose()) {
            window.hide();
            window.destroy();
            return true;
        }
    } catch (destroyError) {
        console.error('[shell] failed to force renderer teardown before shutdown:', destroyError);
    }
    return false;
};

export const createQuiesceApprovedMainWindow = (
    input: QuiesceApprovedMainWindowInput
): (() => Promise<QuitPreparationOutcome>) => {
    const {
        getWindow,
        getDestroyAfterEditorsDetach,
        rendererSessionQuiescer,
        rendererSessionLifecycle,
        windowCloseCoordinator,
        clearCurrentWindow,
    } = input;

    return async (): Promise<QuitPreparationOutcome> => {
        const window = getWindow();
        if (window === undefined || window.isDestroyed()) {
            return 'success';
        }
        let destroyed = false;
        try {
            if (!window.isDestroyed()) {
                const outcome = await rendererSessionQuiescer.request(window);
                if (outcome !== 'success') {
                    return classifyRejectedQuiesce(window, outcome, input);
                }
                const destroyAfterEditorsDetach = getDestroyAfterEditorsDetach();
                if (destroyAfterEditorsDetach !== undefined) {
                    destroyed = await destroyAfterEditorsDetach();
                } else {
                    if (!destroyApprovedWindow(window, windowCloseCoordinator)) {
                        return 'rejected';
                    }
                    destroyed = true;
                }
            }
            return quiescenceOutcome(window, destroyed, rendererSessionLifecycle);
        } catch (error) {
            console.error('[shell] failed to quiesce the renderer before shutdown:', error);
            const forced = forceDestroyIfPermitted(window, windowCloseCoordinator);
            destroyed = destroyed || forced;
            return quiescenceOutcome(window, destroyed, rendererSessionLifecycle);
        } finally {
            if ((destroyed || window.isDestroyed()) && getWindow() === window) {
                clearCurrentWindow();
            }
        }
    };
};
