import { type Device } from '../../models/TrackViewTypes';
import { isEngineHostedPluginDeviceType } from '../../repositories/deviceStrategy/isEngineHostedPluginDeviceType';
import { isUnrenderableCatalogDeviceType } from '../../repositories/deviceStrategy/unrenderableCatalogDeviceTypes';

/**
 * The user-visible reason this render cannot contain `device`, or `undefined`
 * when leaving the device out reproduces what the session plays.
 *
 * `loaded` is whether the device names an instance loaded on the desktop
 * runtime — a parameter snapshot exists for it in
 * `externalPluginParameterStore`, whether or not the native engine has
 * attached it yet. It decides the plugin arm, because a loaded instance
 * sounds live the moment the engine attaches it, which can happen after this
 * render already ran: a plugin loaded while the transport is parked has not
 * attached yet but sounds on the very next Play, so keying the refusal on the
 * narrower attach state would let that instance's offline render go dry. A
 * duplicated track, a track template, a never-loaded device and a
 * browser-build project (whose `loadPlugin` stub writes a snapshot but never
 * sounds, so the desktop-runtime gate excludes it) all carry an
 * `external-plugin` device with nothing loaded behind it, and
 * `TrackNode` then builds a unity pass-through that is silent in playback
 * too. Refusing over one of those would make a project unrenderable over a
 * device it never sounded.
 *
 * The wording names the *render* rather than one command: the same refusal
 * reaches the user through Export, Freeze, Bounce and the stems warning
 * channel, so "Export stopped" read as a lie on three of the four.
 */
export function unrenderableDeviceRefusal(device: Device, trackLabel: string, loaded: boolean): string | undefined {
    if (isEngineHostedPluginDeviceType(device.type)) {
        if (!loaded) {
            return undefined;
        }
        return (
            `Track "${trackLabel}" hosts the plugin "${device.name}" (${device.type}), which only the native ` +
            `engine can render, so this render cannot include it. Bypass or remove the plugin to render without it.`
        );
    }
    if (isUnrenderableCatalogDeviceType(device.type)) {
        // Name it both ways: the rack chip the user has to find is labelled
        // with the display name, while the type is what a bug report or a
        // project file will show.
        return (
            `Track "${trackLabel}" uses the device "${device.name}" (${device.type}), which this build cannot ` +
            `render offline, so this render cannot include it. Remove the device from the track to render without it.`
        );
    }
    return undefined;
}
