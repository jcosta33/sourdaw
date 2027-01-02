import { type PluginInstance } from '../../repositories/pluginBridge/types';

import { type CarriedExternalPluginState } from './carriedExternalPluginStates';

/**
 * `attachment: 'pending'` is an activation that succeeded against a host with
 * no engine running yet: the instance is loaded and holds its parameters, but
 * no engine has taken it, so it processes no audio until one starts and
 * `markExternalPluginEngineAttached` says so. It is `active` rather than
 * `failed` because nothing failed — loading before the first play is the
 * ordinary order a project opens in — and callers that reject a `failed`
 * activation would otherwise refuse every plugin in an unplayed project.
 */
export type ExternalPluginActivationResult =
    | { status: 'active'; attachment?: 'pending' }
    | { status: 'disabled'; message: string }
    | { status: 'failed'; stage: 'load' | 'attach' | 'restore'; reason: string };

/** A loaded instance not yet published, with the id it was asked for by, its scanned portable id and how it was found. */
export type HeldPluginLoad = Readonly<{
    instance: PluginInstance;
    loadPluginId: string;
    portableId?: string;
    foundElsewhere: boolean;
}>;

export type HostedAdoptionWitness = {
    projectId: string;
    deviceId: string;
    stateChunk?: string;
    /** The project's plugin id; the load may have asked for another. */
    pluginId: string;
};

export const externalPluginActivationTasks = new Map<string, Promise<ExternalPluginActivationResult>>();
/**
 * What an activation a rebuild overtook left on its instance: a load it never published (the instance it
 * loaded, or null when the load failed), a published instance it applied no state to, or a carry the
 * plugin accepted, which is the plugin's state now.
 */
export type OvertakenExternalPluginActivation =
    | Readonly<{ left: 'unpublished-load'; load: HeldPluginLoad | null; adoptedFor?: HostedAdoptionWitness }>
    | Readonly<{ left: 'published' }>
    | Readonly<{
          left: 'accepted-carry';
          carried: CarriedExternalPluginState;
          attachment: ExternalPluginActivationResult;
      }>;
/**
 * Tasks that answered superseded and stayed registered so a rebuild's read keeps preserving the stored
 * chunk, with what each left on its instance. Only `clearLoadedExternalPlugins` removes them, so a
 * rebuild whose unload rejected leaves one behind, and the next activation of its instance replaces it
 * instead of answering with it.
 */
export const overtakenExternalPluginActivations = new WeakMap<
    Promise<ExternalPluginActivationResult>,
    OvertakenExternalPluginActivation
>();
export const externalPluginActivationOutcomes = new Map<string, ExternalPluginActivationResult>();
export const externalPluginActivationEpoch = { current: 0 };
