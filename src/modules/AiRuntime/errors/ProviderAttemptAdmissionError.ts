/**
 * A provider attempt the application refused before or during admission, so it never ran.
 * Read by name so the provider loop treats a refusal as a terminal rejected outcome.
 */
export class ProviderAttemptAdmissionError extends Error {
    override readonly name = 'ProviderAttemptAdmissionError';

    constructor(message: string) {
        super(message);
    }
}

export function isProviderAttemptAdmissionError(error: unknown): error is ProviderAttemptAdmissionError {
    return error instanceof Error && error.name === 'ProviderAttemptAdmissionError';
}
