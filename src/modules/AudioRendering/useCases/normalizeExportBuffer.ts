import {
    applyExportNormalization,
    type ApplyExportNormalizationOutput,
} from '../repositories/audioEncoders/applyExportNormalization';

type NormalizeExportBufferInput = {
    buffer: Parameters<typeof applyExportNormalization>[0]['buffer'];
    apply?: boolean;
    targetLufs: number;
    ceilingDbTp: number;
    measurements?: Parameters<typeof applyExportNormalization>[0]['measurements'];
};

/**
 * Normalize a rendered export to a loudness target under a true-peak ceiling.
 * This is the public boundary over the normalization repository.
 */
export function normalizeExportBuffer(input: NormalizeExportBufferInput): ApplyExportNormalizationOutput {
    return applyExportNormalization(input);
}
