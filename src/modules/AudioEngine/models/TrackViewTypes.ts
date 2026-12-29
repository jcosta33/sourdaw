/**
 * AudioEngine-local view shape of Arrangement's Device/Clip/Track models
 * (docs/architecture/03-typescript-module.md §Model isolation across modules).
 * Not re-exports.
 */

export type Device = {
    id: string;
    name: string;
    type: string;
    bypassed: boolean;
    parameterValues: Record<string, number>;
    /** Opaque project-owned state passed through to the device's offline hydrator. */
    deviceState?: unknown;
    externalPluginId?: string;
    externalPluginPortableId?: string;
    externalInstanceId?: string;
};
