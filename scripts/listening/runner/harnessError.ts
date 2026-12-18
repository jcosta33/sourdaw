/** A harness or setup failure (exit code 2), as opposed to a failed expectation (exit code 1). */
export class HarnessError extends Error {}

/**
 * Recovery or preparation refused to start a run because of what a previous run left behind.
 * `outputHeld` says whether the default output now reads BlackHole (held, silent): the run
 * records it, and the remaining scenarios of a `listen:run` do not start.
 */
export class RecoveryRefusal extends HarnessError {
    readonly outputHeld: boolean;
    /** The output reads BlackHole with no record to restore from: only the user can set the real device. */
    readonly noRecord: boolean;

    constructor(message: string, outputHeld: boolean, noRecord = false) {
        super(message);
        this.outputHeld = outputHeld;
        this.noRecord = noRecord;
    }
}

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
