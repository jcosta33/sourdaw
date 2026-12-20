/** A harness or setup failure (exit code 2), as opposed to a failed expectation (exit code 1). */
export class HarnessError extends Error {}

/** Makes a switch over a union exhaustive: a new member fails the type check here. */
export function assertNever(value: never): never {
    throw new HarnessError(`Unhandled case: ${JSON.stringify(value)}`);
}

export function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** For best-effort cleanup: the failure is reported on stderr instead of discarded. */
export function logIgnored(context: string): (error: unknown) => void {
    return (error) => {
        console.error(`${context}: ${describeError(error)}`);
    };
}
