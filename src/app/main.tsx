import { logger } from '#/infra/logger/appLogger';
import { markDesktopWindowVisibilityPending } from '#/utils/DOM/windowVisibility';

import { mountBrowserDisplayScaleHost, resetBrowserDisplayScaleForChildStartup } from './browserDisplayScaleHost';
import { loadAppFonts } from './loadAppFonts';
import { reloadApplication } from './reloadApplication';
import { resolveAppComposition } from './resolveAppComposition';

// Only a failed entry graph before this boundary is safe to reload automatically.
document.documentElement.setAttribute('data-sourdaw-entry-started', '');

const root = document.getElementById('root')!;

function paintAppShellMarker(container: HTMLElement): void {
    document.documentElement.style.height = '100%';
    document.documentElement.style.margin = '0';
    document.documentElement.style.overflow = 'hidden';
    document.documentElement.style.width = '100%';
    document.body.style.height = '100%';
    document.body.style.margin = '0';
    document.body.style.overflow = 'hidden';
    document.body.style.width = '100%';

    const shell = document.createElement('div');
    shell.setAttribute('data-testid', 'app-shell');
    shell.style.width = '100vw';
    shell.style.height = '100vh';
    shell.style.overflow = 'hidden';
    const startup = container.querySelector('#entry-startup');
    if (startup !== null) {
        shell.append(startup);
    }
    container.replaceChildren(shell);
}

const hasDesktopBridge = 'sourdaw' in window;
const composition = resolveAppComposition({
    hasDesktopBridge,
    // CI browser shards serve an e2e-mode production build, which must honour the direct test viewport too.
    isDevelopment: import.meta.env.DEV || import.meta.env.MODE === 'e2e',
    isTopLevel: window.parent === window,
    protocol: window.location.protocol,
    userAgent: navigator.userAgent,
    windowName: window.name,
});

async function rejectIdentityTransitionAfterBootstrapFailure(error: unknown): Promise<void> {
    try {
        const { rejectIdentityTransitionOnBootstrapFailure } =
            await import('./rejectIdentityTransitionOnBootstrapFailure');
        rejectIdentityTransitionOnBootstrapFailure(error);
    } catch {
        const { failProjectIdentityTransitionDependencies } = await import('#/modules/Project/useCases');
        failProjectIdentityTransitionDependencies(error);
    }
}

function importApplicationModules() {
    return Promise.all([
        import('./App'),
        import('./registerDeviceEnginePorts'),
        import('./registerSupportingServicePorts'),
        import('./registerKernelPorts'),
        import('./registerLiveMidiInputPorts'),
        import('./initAudioBufferCacheAccess'),
        import('./configureDeviceRuntimeSink'),
    ]);
}

function initBootShiftDetection(): void {
    void import('#/modules/WorkspaceShell/useCases').then(({ initBootShiftDetector }) => initBootShiftDetector());
}

async function renderApplication(): Promise<void> {
    if (hasDesktopBridge) {
        // The window's first hidden-state answer arrives over IPC; hold the
        // shared display gate closed until then, before any app module can mount
        // a display for a window that is already hidden.
        markDesktopWindowVisibilityPending();
        const [{ initBootShiftDetector, resetDisplayScaleForStartup }, { clearInheritedRetrospectiveCaptureArm }] =
            await Promise.all([
                import('#/modules/WorkspaceShell/useCases'),
                import('./clearInheritedRetrospectiveCaptureArm'),
            ]);
        initBootShiftDetector();
        // Before anything renders, so it is ordered ahead of every arm this
        // renderer can issue.
        clearInheritedRetrospectiveCaptureArm();
        await resetDisplayScaleForStartup();
    } else {
        initBootShiftDetection();
        resetBrowserDisplayScaleForChildStartup();
        paintAppShellMarker(root);
    }

    // A remounted iframe has a 5s window for AppShell. Bootstrap's import graph
    // includes WASM and must not occupy that window; AppShell effects await init.
    void import('./bootstrap')
        .then(({ bootstrapApplication }) => bootstrapApplication())
        .catch((error: unknown) => {
            void rejectIdentityTransitionAfterBootstrapFailure(error);
        });
    const renderingModules = await Promise.all([
        import('#/styles/main.css'),
        import('react-dom/client'),
        import('./ApplicationFirstPaint'),
        import('./registerNotificationEventBus'),
    ]).catch((error: unknown) => {
        window.dispatchEvent(new Event('sourdaw:initial-render-failed'));
        reportError(error);
    });
    if (renderingModules === undefined) {
        return;
    }
    const [, { createRoot }, { ApplicationFirstPaint }, { registerNotificationEventBus }] = renderingModules;
    registerNotificationEventBus();
    const reactRoot = createRoot(root);
    // The first render waits for the fonts for at most one second (see loadAppFonts).
    // A failed load is logged and the paint goes ahead.
    const firstPaint = loadAppFonts()
        .catch((error: unknown) => {
            logger.error(new Error('The application fonts failed to load', { cause: error }));
        })
        .then(() => reactRoot.render(<ApplicationFirstPaint />));
    // The chain starts before the fonts settle so the download overlaps the wait.
    // The identical specifiers preserve evaluated module identities; retry only
    // this graph's failed fetch, without replaying any startup work above.
    void importApplicationModules()
        .catch(async (error: unknown) => {
            const firstImportError = error;
            // A rejected graph can still have failing sibling fetches in flight.
            // Give their module-map entries time to settle before the sole retry.
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
            return importApplicationModules().catch((error: unknown) => {
                throw new AggregateError([firstImportError, error], 'Sourdaw App import failed after its single retry');
            });
        })
        .then(
            ([
                { App },
                { registerDeviceEnginePorts },
                { registerSupportingServicePorts },
                { registerKernelPorts },
                { registerLiveMidiInputPorts },
                { initAudioBufferCacheAccess },
                { configureDeviceRuntimeSink },
            ]) => {
                // Bootstrap resolves independently and may not have run yet. The
                // preset browser reads factory presets while App renders, and the
                // factory library seed App starts on mount caches enough buffers to
                // reach the audio cache's eviction, which reads the buffer-cache
                // ports, and the device runtime sink throws when read unfilled. So
                // these six port groups are filled here, before the
                // first App render, whichever import finishes first. Bootstrap
                // fills them again in its own order; a registrar fills the same
                // ports with the same implementations each time, so the second
                // call changes nothing.
                registerDeviceEnginePorts();
                registerSupportingServicePorts();
                registerKernelPorts();
                registerLiveMidiInputPorts();
                initAudioBufferCacheAccess();
                configureDeviceRuntimeSink();
                return App;
            }
        )
        .then(
            async (App) => {
                await firstPaint;
                return reactRoot.render(<App />);
            },
            async (error: unknown) => {
                await firstPaint;
                // Logged, not raised: the reload view below recovers this failure, so it is
                // no uncaught page error, unlike a failed first paint.
                logger.error(new Error('The application module failed to load', { cause: error }));
                document.documentElement.style.visibility = 'visible';
                return reactRoot.render(<ApplicationFirstPaint onReload={() => reloadApplication(window.location)} />);
            }
        );
    await firstPaint;
}

async function renderDesktopStartupError(): Promise<void> {
    const [, { createRoot }, { DesktopStartupError }] = await Promise.all([
        import('#/styles/main.css'),
        import('react-dom/client'),
        import('./DesktopStartupError'),
    ]);
    document.documentElement.style.visibility = 'visible';
    createRoot(root).render(<DesktopStartupError onReload={() => reloadApplication(window.location)} />);
}

if (composition === 'browser-host') {
    mountBrowserDisplayScaleHost(root);
} else if (composition === 'desktop-startup-error') {
    void renderDesktopStartupError();
} else {
    void renderApplication();
}
