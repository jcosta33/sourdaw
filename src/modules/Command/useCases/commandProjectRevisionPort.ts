type CommandProjectRevisionProvider = () => string;
type CommandProjectRevisionLiveMatch = (expectedRevision: string) => boolean;
type CommandProjectMutationAuthority = {
    revisionProvider: CommandProjectRevisionProvider;
    captureMutationAuthorization: (options: { rejectForeignPendingWrites: true }) => () => boolean;
};

let provider: CommandProjectRevisionProvider | null = null;
let liveMatch: CommandProjectRevisionLiveMatch | null = null;
let mutationAuthority: CommandProjectMutationAuthority | null = null;
let configurationGeneration = 0;

function readProvider(): CommandProjectRevisionProvider {
    if (provider === null) {
        throw new Error(
            'commandProjectRevisionPort: no project revision provider is registered; call commandProjectRevisionPort.setProvider() from registerCorePorts() in src/app/bootstrap.ts'
        );
    }
    return provider;
}

function readLiveMatch(): CommandProjectRevisionLiveMatch {
    if (liveMatch === null) {
        throw new Error(
            'commandProjectRevisionPort: no live revision matcher is registered; call commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites() from registerCorePorts() in src/app/bootstrap.ts'
        );
    }
    return liveMatch;
}

function readMutationAuthority(): CommandProjectMutationAuthority {
    if (mutationAuthority === null) {
        throw new Error(
            'commandProjectRevisionPort: no mutation authority is registered; call commandProjectRevisionPort.configureMutationAuthority() from registerKernelPorts() in src/app/registerKernelPorts.ts'
        );
    }
    return mutationAuthority;
}

export const commandProjectRevisionPort = {
    capture(): string {
        return readProvider()();
    },
    configureMutationAuthority(authority: CommandProjectMutationAuthority): void {
        if (mutationAuthority === null) {
            mutationAuthority = {
                revisionProvider: authority.revisionProvider,
                captureMutationAuthorization: authority.captureMutationAuthorization,
            };
            return;
        }
        if (
            mutationAuthority.revisionProvider !== authority.revisionProvider ||
            mutationAuthority.captureMutationAuthorization !== authority.captureMutationAuthorization
        ) {
            throw new Error(
                'commandProjectRevisionPort.configureMutationAuthority: the authority differs from the registered one'
            );
        }
    },
    /** Capture outside a change and invoke in the executing transaction before its first publication. */
    captureMutationAuthorization(): () => boolean {
        const capturedProvider = readProvider();
        const authority = readMutationAuthority();
        const capturedGeneration = configurationGeneration;
        const capturedRevision = capturedProvider();
        let ownsMutations: (() => boolean) | null = null;
        if (authority.revisionProvider === capturedProvider) {
            ownsMutations = authority.captureMutationAuthorization({ rejectForeignPendingWrites: true });
        }
        return () => {
            if (configurationGeneration !== capturedGeneration || provider !== capturedProvider) {
                return false;
            }
            if (ownsMutations) {
                return ownsMutations();
            }
            return capturedProvider() === capturedRevision;
        };
    },
    /**
     * The registered matcher answers alone, even for the exact live revision: the provider reads heads
     * as they stand, while the matcher may first settle store writes the heads do not hold yet.
     */
    matchesLiveIgnoringSaveWrites(expectedRevision: string): boolean {
        return readLiveMatch()(expectedRevision);
    },
    setProvider(nextProvider: CommandProjectRevisionProvider): void {
        configurationGeneration += 1;
        provider = nextProvider;
    },
    setLiveMatchIgnoringSaveWrites(nextMatch: CommandProjectRevisionLiveMatch): void {
        configurationGeneration += 1;
        liveMatch = nextMatch;
    },
};
