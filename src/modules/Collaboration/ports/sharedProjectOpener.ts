/**
 * Opening a host's project replaces the open one, which Project owns. Importing
 * Project's use cases here would close a module cycle, so the composition root
 * supplies the opener.
 */
type SharedProjectOpener = {
    /**
     * Save and close the open project, then open `document` in its place without
     * leaving the collaboration session. `shouldContinue` turns false once the
     * join that asked is no longer current. `opened-without-saving` means the
     * user chose to leave the open project unsaved.
     */
    openSharedProject: (input: {
        document: Uint8Array;
        shouldContinue: () => boolean;
    }) => Promise<'opened' | 'opened-without-saving' | 'stayed' | 'superseded' | 'failed'>;
};

let provider: SharedProjectOpener | null = null;

export function configureSharedProjectOpener(nextProvider: SharedProjectOpener): void {
    provider = nextProvider;
}

export const sharedProjectOpening: SharedProjectOpener = {
    openSharedProject(input) {
        if (provider === null) {
            throw new Error(
                'sharedProjectOpening.openSharedProject: no opener is registered; call configureSharedProjectOpener() from registerCorePorts() in src/app/bootstrap.ts'
            );
        }
        return provider.openSharedProject(input);
    },
};
