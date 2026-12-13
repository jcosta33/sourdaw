import { logger } from '#/infra/logger/appLogger';
import { applyImportedProjectData, runProjectLoadTransaction } from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type DawProjectImportWarning } from './dawProjectTypes';
import { decodeDawProjectAssets } from './decodeDawProjectAssets';
import { mapToProjectData } from './mapToProjectData';
import { parseDawProject } from './parseDawProject';

export type ImportDawProjectInput = {
    buffer: ArrayBuffer;
    fileName: string;
    /** `discard` when the user chose to leave the open project without saving. */
    outgoingProject?: Parameters<typeof applyImportedProjectData>[0]['outgoingProject'];
    /** The caller keeps this true only while the user still wants this replacement. */
    shouldProceed?: () => boolean;
};

export type ImportDawProjectResult = { ok: boolean; warnings: DawProjectImportWarning[] };
export type ImportDawProjectOutput = Promise<ImportDawProjectResult>;

function warningMessage(warning: DawProjectImportWarning, index: number, total: number): string {
    const subject = `${warning.sourceType} "${warning.name}" on "${warning.context}"`;
    let detail: string;
    if (warning.kind === 'unsupported-device') {
        detail = `${subject} was replaced with a gain device`;
        if (warning.details?.length) {
            detail += `; ${warning.details.join(', ')} not imported`;
        }
    } else if (warning.kind === 'unsupported-device-settings') {
        detail = `Settings for ${subject} were not imported`;
    } else if (warning.kind === 'missing-audio') {
        detail = `Audio for ${subject} could not be loaded`;
    } else if (warning.handling === 'partial') {
        detail = `${subject} was partially imported: ${(warning.details ?? []).join(', ')}`;
    } else if (warning.handling === 'substituted') {
        detail = `${subject} was substituted`;
        if (warning.details?.length) {
            detail += `; ${warning.details.join(', ')} not imported`;
        }
    } else {
        detail = `${subject} was not imported`;
    }
    return `DAWproject warning ${String(index + 1)}/${String(total)}: ${detail}. Dismiss to read the next warning.`;
}

function combineMissingAudioWithPartialWarnings(warnings: DawProjectImportWarning[]): void {
    for (let index = warnings.length - 1; index >= 0; index--) {
        const missing = warnings[index];
        if (!missing || missing.kind !== 'missing-audio') {
            continue;
        }
        const partial = warnings.find(
            (warning) => warning.sourceOrder === missing.sourceOrder && warning.handling === 'partial'
        );
        if (!partial) {
            continue;
        }
        const partialDetails = partial.details ?? [];
        partial.details = [...partialDetails, 'audio could not be loaded'];
        warnings.splice(index, 1);
    }
}

async function parseWhileAuthorized(
    buffer: ArrayBuffer,
    shouldContinue: () => boolean
): Promise<Awaited<ReturnType<typeof parseDawProject>> | null> {
    const controller = new AbortController();
    const checkAuthority = (): void => {
        if (!shouldContinue()) {
            controller.abort();
        }
    };
    checkAuthority();
    // Before preparation the replacement authority is a predicate with no revocation event.
    const authorityTimer = setInterval(checkAuthority, 200);
    try {
        return await parseDawProject(buffer, controller.signal);
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        if (shouldContinue()) {
            notifyUser(`Failed to read DAWproject file: ${message}`, 'error');
        }
        if (!(controller.signal.aborted && error instanceof DOMException && error.name === 'AbortError')) {
            logger.warn('[importDawProject] parse failure', error);
        }
        return null;
    } finally {
        clearInterval(authorityTimer);
    }
}

export async function importDawProject(input: ImportDawProjectInput): ImportDawProjectOutput {
    const { shouldProceed = () => true } = input;
    const transaction = runProjectLoadTransaction();
    const shouldContinue = (): boolean => transaction.canActivate() && shouldProceed();
    const parsed = await parseWhileAuthorized(input.buffer, shouldContinue);
    if (!parsed) {
        return { ok: false, warnings: [] };
    }

    const warnings = parsed.warnings?.slice() ?? [];
    if (!shouldContinue()) {
        return { ok: false, warnings };
    }

    const { audioBuffers, bufferIdsByPath, failedPaths } = await decodeDawProjectAssets({
        audioAssets: parsed.audioAssets,
        shouldContinue,
    });
    if (!shouldContinue()) {
        return { ok: false, warnings };
    }
    if (failedPaths.length > 0) {
        logger.warn(`[importDawProject] Failed to decode ${String(failedPaths.length)} audio asset(s)`, failedPaths);
    }

    const projectData = mapToProjectData({
        parsed,
        bufferIdsByPath,
        fileName: input.fileName,
        warnings,
    });
    combineMissingAudioWithPartialWarnings(warnings);
    warnings.sort((a, b) => a.sourceOrder - b.sourceOrder);

    try {
        // The decoded PCM travels beside the project data rather than inside
        // it: `projectData.audioBuffers` is the base64 shape a `.sourdaw` file
        // carries, and nothing here needs to survive JSON (ADR 0013).
        const ok = await applyImportedProjectData({
            data: projectData,
            decodedAudioBuffers: audioBuffers,
            outgoingProject: input.outgoingProject,
            shouldProceed,
            transaction,
        });
        const reportOk = ok && shouldContinue();
        if (reportOk) {
            const trackCount = projectData.arrangement.tracks.length;
            for (const [index, warning] of warnings.entries()) {
                notifyUser(warningMessage(warning, index, warnings.length), 'warning');
            }
            notifyUser(`Imported ${parsed.meta.title || input.fileName} (${String(trackCount)} tracks)`, 'success');
        }
        return { ok: reportOk, warnings };
    } catch (error) {
        if (shouldContinue()) {
            notifyUser('Failed to apply imported DAWproject data', 'error');
        }
        logger.warn('[importDawProject] apply failure', error);
        return { ok: false, warnings };
    }
}
