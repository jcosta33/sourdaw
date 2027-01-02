export type CleanupWavReplacementDirectoryInput = {
    testPassed: boolean;
    releaseOpenWritables: () => Promise<void>;
    removeDirectory: () => Promise<void>;
};

function isNotFoundError(error: unknown): boolean {
    return error instanceof DOMException && error.name === 'NotFoundError';
}

export function settledDirectoryEntries(names: readonly string[]): string[] {
    return [...names].sort();
}

export function inFlightDirectoryEntries(names: readonly string[], destination: string): string[] {
    const swapName = `${destination}.crswap`;
    return names.filter((name) => name !== swapName).sort();
}

export async function cleanupWavReplacementDirectory(input: CleanupWavReplacementDirectoryInput): Promise<void> {
    if (input.testPassed) {
        try {
            await input.removeDirectory();
        } catch (error) {
            if (!isNotFoundError(error)) {
                throw error;
            }
        }
        return;
    }

    try {
        await input.releaseOpenWritables();
    } catch (error) {
        console.warn('WAV replacement cleanup failed to release open writables:', error);
    }

    try {
        await input.removeDirectory();
    } catch (error) {
        console.warn('WAV replacement cleanup failed to remove directory:', error);
    }
}
