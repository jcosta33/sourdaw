import { createStore } from '#/infra/store/createStore';

export type PluginSafeStartPolicy =
    | { readonly mode: 'normal' }
    | { readonly mode: 'skip-all' }
    | {
          readonly mode: 'skip-plugins';
          readonly skippedPluginIds: readonly string[];
          readonly skippedPluginNames: readonly string[];
      };

export type PluginSafeStartState = {
    readonly policy: PluginSafeStartPolicy;
    readonly allowedInstanceIds: readonly string[];
    readonly armedForNextSwitch: boolean;
    readonly ownerToken: number;
};

export const defaultPluginSafeStartState: PluginSafeStartState = {
    policy: { mode: 'normal' },
    allowedInstanceIds: [],
    armedForNextSwitch: false,
    ownerToken: 0,
};

export const pluginSafeStartStore = createStore<PluginSafeStartState>({
    initialData: defaultPluginSafeStartState,
});
