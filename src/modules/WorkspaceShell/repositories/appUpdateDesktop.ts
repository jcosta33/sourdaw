import { desktopAppUpdate, isDesktopRuntime } from '#/utils/desktopBridge';

/** Desktop update-check and release-page I/O stays behind the WorkspaceShell repository boundary. */
export function appUpdateDesktop() {
    return isDesktopRuntime() ? desktopAppUpdate() : undefined;
}
