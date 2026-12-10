let readSettledProjectId: () => string | undefined = () => undefined;

/** Bootstrap provides Project's settled identity without adding a dependency on Project. */
export const hostedPluginProjectIdentity = {
    read: () => readSettledProjectId(),
    setProvider(provider: () => string | undefined): void {
        readSettledProjectId = provider;
    },
};
