import { isCrumbsChainDevice } from './isCrumbsChainDevice';
import { soundsNativeNotes } from './soundsNativeNotes';

/**
 * Whether a built-in device the native session carries takes live notes: the
 * spliced Crumbs sampler, which has no engine body (so `soundsNativeNotes`
 * answers false for it), or a type whose engine body sounds notes.
 *
 * Runs once per live note, so it holds no table of its own: an exact string
 * comparison, then `soundsNativeNotes`.
 */
export function takesCarriedNativeNotes(deviceType: string): boolean {
    return isCrumbsChainDevice(deviceType) || soundsNativeNotes(deviceType);
}
