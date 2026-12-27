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
    /** Optional load transaction allocated earlier at user intent time. */
    transaction?: Parameters<typeof applyImportedProjectData>[0]['transaction'];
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

type ProjectLoadTransaction = NonNullable<ImportDawProjectInput['transaction']>;
type ParsedDawProject = Awaited<ReturnType<typeof parseDawProject>>;
type DecodedDawProjectAudio = Awaited<ReturnType<typeof decodeDawProjectAssets>>['audioBuffers'];
type MappedProjectData = ReturnType<typeof mapToProjectData>;

function defaultShouldProceed(): boolean {
    return true;
}

async function parseDawProjectSafe(
    buffer: ArrayBuffer,
    transaction: ProjectLoadTransaction,
    shouldContinue: () => boolean
): Promise<ParsedDawProject | null> {
    const controller = new AbortController();
    function checkAuthority(): void {
        if (!shouldContinue()) {
            controller.abort();
        }
    }
    checkAuthority();
    // Before preparation the replacement authority is a predicate with no revocation event.
    const authorityTimer = setInterval(checkAuthority, 200);
    try {
        const parsed = await parseDawProject(buffer, controller.signal);
        if (!shouldContinue()) {
            transaction.abandon();
            return null;
        }
        return parsed;
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        const stillCurrent = shouldContinue();
        transaction.abandon();
        if (stillCurrent) {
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

function notifyImportOutcome(title: string, trackCount: number, warnings: DawProjectImportWarning[]): void {
    for (const [index, warning] of warnings.entries()) {
        notifyUser(warningMessage(warning, index, warnings.length), 'warning');
    }
    notifyUser(`Imported ${title} (${String(trackCount)} tracks)`, 'success');
}

type DecodeAndMapInput = {
    fileName: string;
    parsed: ParsedDawProject;
    shouldContinue: () => boolean;
    transaction: ProjectLoadTransaction;
    warnings: DawProjectImportWarning[];
};

type PreparedDawProjectData = {
    audioBuffers: DecodedDawProjectAudio;
    projectData: MappedProjectData;
};

async function decodeAndMapDawProject(input: DecodeAndMapInput): Promise<PreparedDawProjectData | null> {
    const { fileName, parsed, shouldContinue, transaction, warnings } = input;
    let completed = false;
    try {
        const { audioBuffers, bufferIdsByPath, assetHashesByPath, failedPaths } = await decodeDawProjectAssets({
            audioAssets: parsed.audioAssets,
            shouldContinue,
        });
        if (!shouldContinue()) {
            transaction.abandon();
            completed = true;
            return null;
        }
        if (failedPaths.length > 0) {
            logger.warn(
                `[importDawProject] Failed to decode ${String(failedPaths.length)} audio asset(s)`,
                failedPaths
            );
        }

        const projectData = mapToProjectData({
            parsed,
            bufferIdsByPath,
            assetHashesByPath,
            fileName,
            warnings,
        });
        combineMissingAudioWithPartialWarnings(warnings);
        warnings.sort((a, b) => a.sourceOrder - b.sourceOrder);
        completed = true;
        return { audioBuffers, projectData };
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        const stillCurrent = shouldContinue();
        transaction.abandon();
        completed = true;
        if (stillCurrent) {
            notifyUser(`Failed to read DAWproject file: ${message}`, 'error');
        }
        logger.warn('[importDawProject] decode/map failure', error);
        return null;
    } finally {
        if (!completed) {
            transaction.abandon();
        }
    }
}

type ApplyAndNotifyInput = {
    audioBuffers: DecodedDawProjectAudio;
    outgoingProject: ImportDawProjectInput['outgoingProject'];
    projectData: MappedProjectData;
    shouldContinue: () => boolean;
    shouldProceed: () => boolean;
    title: string;
    transaction: ProjectLoadTransaction;
    warnings: DawProjectImportWarning[];
};

async function applyAndNotifyDawProject(input: ApplyAndNotifyInput): Promise<boolean> {
    const { audioBuffers, outgoingProject, projectData, shouldContinue, shouldProceed, title, transaction, warnings } =
        input;
    try {
        // The decoded PCM travels beside the project data rather than inside
        // it: `projectData.audioBuffers` is the base64 shape a `.sourdaw` file
        // carries, and nothing here needs to survive JSON (ADR 0013).
        const ok = await applyImportedProjectData({
            data: projectData,
            decodedAudioBuffers: audioBuffers,
            outgoingProject,
            shouldProceed,
            transaction,
        });
        if (!ok) {
            transaction.abandon();
        }
        const reportOk = ok && shouldContinue();
        if (reportOk) {
            notifyImportOutcome(title, projectData.arrangement.tracks.length, warnings);
        }
        return reportOk;
    } catch (error) {
        const stillCurrent = shouldContinue();
        transaction.abandon();
        if (stillCurrent) {
            notifyUser('Failed to apply imported DAWproject data', 'error');
        }
        logger.warn('[importDawProject] apply failure', error);
        return false;
    }
}

export async function importDawProject(input: ImportDawProjectInput): ImportDawProjectOutput {
    const { shouldProceed = defaultShouldProceed, transaction = runProjectLoadTransaction() } = input;
    function shouldContinue(): boolean {
        return transaction.canActivate() && shouldProceed();
    }
    if (!shouldContinue()) {
        transaction.abandon();
        return { ok: false, warnings: [] };
    }
    const parsed = await parseDawProjectSafe(input.buffer, transaction, shouldContinue);
    if (parsed === null) {
        return { ok: false, warnings: [] };
    }

    const warnings = parsed.warnings?.slice() ?? [];
    const prepared = await decodeAndMapDawProject({
        fileName: input.fileName,
        parsed,
        shouldContinue,
        transaction,
        warnings,
    });
    if (prepared === null) {
        return { ok: false, warnings };
    }

    const ok = await applyAndNotifyDawProject({
        audioBuffers: prepared.audioBuffers,
        outgoingProject: input.outgoingProject,
        projectData: prepared.projectData,
        shouldContinue,
        shouldProceed,
        title: parsed.meta.title || input.fileName,
        transaction,
        warnings,
    });
    return { ok, warnings };
}
