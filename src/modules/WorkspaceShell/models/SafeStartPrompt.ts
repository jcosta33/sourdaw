export type SafeStartPluginSummary = {
    readonly instanceId: string;
    readonly pluginId: string;
    readonly pluginName: string;
};

export type SafeStartPromptState = {
    readonly reason: 'crash' | 'user-requested';
    readonly projectId?: string;
    readonly projectName?: string;
    readonly loadingPlugins: readonly SafeStartPluginSummary[];
};
