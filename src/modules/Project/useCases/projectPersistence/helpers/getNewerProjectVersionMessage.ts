import { isDesktopRuntime } from '#/utils/desktopRuntime';

/** User-facing notice explaining why a project made by a newer version of Sourdaw cannot be opened. */
export function getNewerProjectVersionMessage(): string {
    return isDesktopRuntime()
        ? 'This project was made with a newer version of Sourdaw. Update the app to open it.'
        : 'This project was made with a newer version of Sourdaw. Reload the page to update and open it.';
}
