export function finalRollAdmission(input: {
    validateModel?: () => void;
    validateInput?: () => void;
    ownsDetector?: () => boolean;
    claim: () => void;
    deferCountInCarrier?: boolean;
}): Readonly<{ validate: () => void; claim: () => void }> | undefined {
    const { validateModel, validateInput, ownsDetector, claim, deferCountInCarrier = false } = input;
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
