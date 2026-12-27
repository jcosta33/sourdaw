let readSettledProjectId: (() => string | undefined) | undefined;

/** Bootstrap provides Project's settled identity without adding a dependency on Project. */
export const hostedPluginProjectIdentity = {
    read(): string | undefined {
        if (readSettledProjectId === undefined) {
            throw new Error(
                'hostedPluginProjectIdentity is unregistered. Call bootstrapApplication from src/app/bootstrap.'
            );
        }
        return readSettledProjectId();
    },
    setProvider(provider: () => string | undefined): void {
        readSettledProjectId = provider;
    },
};
