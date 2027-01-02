import { desktopSafeStart, isDesktopRuntime } from '#/utils/desktopBridge';

/** Desktop crash-marker and safe-start IO stays behind the WorkspaceShell repository boundary. */
export const safeStartDesktop = () => (isDesktopRuntime() ? desktopSafeStart() : undefined);
