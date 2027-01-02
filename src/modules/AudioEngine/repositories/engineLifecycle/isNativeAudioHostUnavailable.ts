import { isNativeHostUnavailableError } from '#/utils/desktopBridge';

/** True when a native audio command failed only because the desktop shell has no native host addon loaded. */
export function isNativeAudioHostUnavailable(error: unknown): boolean {
    return isNativeHostUnavailableError(error);
}
