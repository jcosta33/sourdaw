import { dispatchFocusedNativeMenuIntent } from './applicationMenu.js';
import { createQuitHandler, type PreventableEvent, type QuitDependencies, type ShutdownOutcome } from './shutdown.js';

import type {
    ApplicationMenuTemplateItem,
    NativeMenuIntent,
    NativeTextEditTarget,
    NativeResponderEditAction,
} from './applicationMenu.js';

export const installMacApplicationMenu = <Menu>({
    isMac,
    build,
    set,
    template,
}: {
    readonly isMac: boolean;
    readonly build: (template: ApplicationMenuTemplateItem[]) => Menu;
    readonly set: (menu: Menu) => void;
    readonly template: ApplicationMenuTemplateItem[];
}): void => {
    if (isMac) {
        set(build(template));
    }
};

export const requestApprovedWindowClose = ({
    event,
    requestClose,
    close,
}: {
    readonly event: PreventableEvent;
    readonly requestClose: () => Promise<boolean>;
    readonly close: () => void;
}): void => {
    event.preventDefault();
    void requestClose().then(
        (approved) => {
            if (approved) {
                close();
            }
        },
        () => undefined
    );
};

export type ShellQuitDependencies = Required<Pick<QuitDependencies, 'canQuit' | 'beforeRun'>> &
    Omit<QuitDependencies, 'canQuit' | 'beforeRun'>;

export const composeQuitHandler = (
    run: () => Promise<ShutdownOutcome>,
    dependencies: ShellQuitDependencies
): ((event: PreventableEvent) => void) => createQuitHandler(run, dependencies);

export const shouldRecreateRendererAfterCrash = (lifecycle: {
    readonly shouldRecreateAfterCrash: () => boolean;
}): boolean => lifecycle.shouldRecreateAfterCrash();

/** The shell's testable composition root; main supplies Electron concretions only. */
export const createShellComposition = <Menu>({
    isMac,
    buildMenu,
    setMenu,
    getMainTarget,
    isMainTargetFocused,
    sendToNativeResponder,
    dispatchMenuIntent,
    runShutdown,
    quitDependencies,
    lifecycle,
}: {
    readonly isMac: boolean;
    readonly buildMenu: (template: ApplicationMenuTemplateItem[]) => Menu;
    readonly setMenu: (menu: Menu) => void;
    readonly getMainTarget: () => NativeTextEditTarget | undefined;
    readonly isMainTargetFocused: () => boolean;
    readonly sendToNativeResponder?: (action: NativeResponderEditAction) => void;
    readonly dispatchMenuIntent: (intent: NativeMenuIntent) => void;
    readonly runShutdown: () => Promise<ShutdownOutcome>;
    readonly quitDependencies: ShellQuitDependencies;
    readonly lifecycle: { readonly shouldRecreateAfterCrash: () => boolean };
}) => ({
    sendMenuIntent: (intent: NativeMenuIntent): void => {
        const target = getMainTarget();
        if (intent.action.startsWith('edit:') && target !== undefined) {
            dispatchFocusedNativeMenuIntent({
                intent,
                isMainWindowFocused: isMainTargetFocused(),
                target,
                send: dispatchMenuIntent,
                sendToNativeResponder,
            });
            return;
        }
        dispatchMenuIntent(intent);
    },
    installMenu: (template: ApplicationMenuTemplateItem[]): void =>
        installMacApplicationMenu({ isMac, build: buildMenu, set: setMenu, template }),
    beforeQuit: composeQuitHandler(runShutdown, quitDependencies),
    shouldRecreateAfterCrash: (): boolean => shouldRecreateRendererAfterCrash(lifecycle),
});

type ProductionShellWindow = {
    readonly isDestroyed: () => boolean;
    readonly webContents: NativeTextEditTarget;
};

/** Maps the live Electron ownership seams into the policy-only shell composition. */
export const createProductionShellComposition = <Menu>({
    isMac,
    buildMenu,
    setMenu,
    getMainWindow,
    getFocusedWindow,
    isDetachedPanelWindow,
    getDetachedPanelTarget,
    sendToFirstResponder,
    menuDispatcher,
    runShutdown,
    closeCoordinator,
    quit,
    lifecycle,
}: {
    readonly isMac: boolean;
    readonly buildMenu: (template: ApplicationMenuTemplateItem[]) => Menu;
    readonly setMenu: (menu: Menu) => void;
    readonly getMainWindow: () => ProductionShellWindow | undefined;
    readonly getFocusedWindow: () => unknown;
    readonly isDetachedPanelWindow?: (window: unknown) => boolean;
    readonly getDetachedPanelTarget?: (window: unknown) => NativeTextEditTarget | undefined;
    readonly sendToFirstResponder: (action: NativeResponderEditAction) => void;
    readonly menuDispatcher: { readonly dispatch: (intent: NativeMenuIntent) => void };
    readonly runShutdown: () => Promise<ShutdownOutcome>;
    readonly closeCoordinator: { readonly requestClose: () => Promise<boolean> };
    readonly quit: Required<Pick<QuitDependencies, 'exit' | 'report'>> & {
        readonly quiesceBeforeQuit: NonNullable<QuitDependencies['beforeRun']>;
        readonly timers?: QuitDependencies['timers'];
    };
    readonly lifecycle: {
        readonly approveTeardown: () => void;
        readonly shouldRecreateAfterCrash: () => boolean;
    };
}) => {
    const quitDependencies: ShellQuitDependencies = {
        canQuit: async () => {
            const approved = await closeCoordinator.requestClose();
            if (approved) {
                lifecycle.approveTeardown();
            }
            return approved;
        },
        beforeRun: quit.quiesceBeforeQuit,
        exit: quit.exit,
        report: quit.report,
    };
    return createShellComposition({
        isMac,
        buildMenu,
        setMenu,
        getMainTarget: () => {
            const focused = getFocusedWindow();
            if (isDetachedPanelWindow?.(focused) === true) {
                const detachedTarget = getDetachedPanelTarget?.(focused);
                if (detachedTarget !== undefined) {
                    return detachedTarget;
                }
            }
            const window = getMainWindow();
            return window === undefined || window.isDestroyed() ? undefined : window.webContents;
        },
        isMainTargetFocused: () => {
            const focused = getFocusedWindow();
            if (isDetachedPanelWindow?.(focused) === true) {
                return true;
            }
            const window = getMainWindow();
            return window !== undefined && !window.isDestroyed() && focused === window;
        },
        sendToNativeResponder: isMac ? sendToFirstResponder : undefined,
        dispatchMenuIntent: (intent) => menuDispatcher.dispatch(intent),
        runShutdown,
        quitDependencies: quit.timers === undefined ? quitDependencies : { ...quitDependencies, timers: quit.timers },
        lifecycle,
    });
};
