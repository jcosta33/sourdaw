export type ProjectIdentityTransitionDependencies = {
    leaveCollaborationSession: () => Promise<void>;
    /** Consume durable owner handoffs only after this load proved the persisted root identity. */
    resumeDurableAssetOwnerHandoffsAfterProjectLoad?: (authority: {
        ownerId: string;
        isCurrent: () => boolean;
        signal: AbortSignal;
    }) => Promise<void>;
};

type ConfiguredBarrier = {
    promise: Promise<void>;
    resolve: () => void;
    reject: (reason: unknown) => void;
};

function createConfiguredBarrier(): ConfiguredBarrier {
    let resolveBarrier = (): void => {};
    let rejectBarrier = (_reason: unknown): void => {};
    const promise = new Promise<void>((resolve, reject) => {
        resolveBarrier = resolve;
        rejectBarrier = reject;
    });
    void promise.catch(() => undefined);
    return { promise, resolve: resolveBarrier, reject: rejectBarrier };
}

let configuredBarrier = createConfiguredBarrier();
let isConfigured = false;
let isFailed = false;

let dependencies: ProjectIdentityTransitionDependencies | null = null;

export const projectIdentityTransitionConfiguration = {
    when(): Promise<void> {
        return configuredBarrier.promise;
    },
    require(): ProjectIdentityTransitionDependencies {
        if (dependencies === null) {
            throw new Error(
                'projectIdentityTransitionDependencies: no identity transition dependencies are registered; call setProjectIdentityTransitionDependencies() from configureProjectTimeAndIdentity() in src/app/bootstrap.ts'
            );
        }
        return dependencies;
    },
    apply(next: ProjectIdentityTransitionDependencies): void {
        dependencies = next;
        if (isConfigured || isFailed) {
            return;
        }
        isConfigured = true;
        configuredBarrier.resolve();
    },
    fail(reason: unknown): void {
        if (isConfigured || isFailed) {
            return;
        }
        isFailed = true;
        configuredBarrier.reject(reason);
    },
    reset(): void {
        dependencies = null;
        isConfigured = false;
        isFailed = false;
        configuredBarrier = createConfiguredBarrier();
    },
};
