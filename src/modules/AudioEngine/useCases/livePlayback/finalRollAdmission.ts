export function finalRollAdmission(
    validateModel: (() => void) | undefined,
    validateInput: (() => void) | undefined,
    ownsDetector: (() => boolean) | undefined,
    claim: () => void,
    deferCountInCarrier = false
): Readonly<{ validate: () => void; claim: () => void }> | undefined {
    if (!validateModel && !validateInput && !ownsDetector && !deferCountInCarrier) {
        return undefined;
    }
    return {
        validate: () => {
            validateModel?.();
            validateInput?.();
            if (ownsDetector && !ownsDetector()) {
                throw new Error('Saved CLAP detector route or attachment changed before playback');
            }
        },
        claim,
    };
}
