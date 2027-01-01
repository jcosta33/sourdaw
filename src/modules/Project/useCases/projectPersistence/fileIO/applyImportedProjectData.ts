import { checkProjectDataVersion } from '../../../models/ProjectData';
import { forgetPreviousProjectFolder } from '../helpers/forgetPreviousProjectFolder';
import { isHydratableProjectData } from '../helpers/isHydratableProjectData';
import { normalizeLegacyProjectData } from '../helpers/normalizeLegacyProjectData';
import { replaceProjectData } from '../helpers/replaceProjectData';
import { type OutgoingProjectDisposition } from '../helpers/resetCrdtProjectWithTransportStopped';
import { type ProjectLoadTransaction, runProjectLoadTransaction } from '../helpers/runProjectLoadTransaction';

type ApplyImportedProjectDataInput = {
    data: unknown;
    /** Buffers an importer already decoded, keyed by buffer id. Interchange
     * formats that carry their own audio assets hand the AudioBuffers over
     * directly instead of encoding them into the project snapshot. */
    decodedAudioBuffers?: Record<string, AudioBuffer>;
    decodedDurabilitySources?: Parameters<typeof replaceProjectData>[0]['decodedDurabilitySources'];
    decodedFreezeProjectIds?: Parameters<typeof replaceProjectData>[0]['decodedFreezeProjectIds'];
    /** `discard` when the user chose to leave the outgoing project without saving. */
    outgoingProject?: OutgoingProjectDisposition;
    /** The caller keeps this true only while the user still wants this replacement. */
    shouldProceed?: () => boolean;
    transaction?: ProjectLoadTransaction;
};

export async function applyImportedProjectData({
    data,
    decodedAudioBuffers,
    decodedDurabilitySources,
    decodedFreezeProjectIds,
    outgoingProject,
    shouldProceed,
    transaction,
}: ApplyImportedProjectDataInput): Promise<boolean> {
    if (checkProjectDataVersion(data).status === 'too-new') {
        return false;
    }
    const normalizedData = normalizeLegacyProjectData(data);
    if (!isHydratableProjectData(normalizedData)) {
        return false;
    }

    const result = await replaceProjectData({
        context: 'applyImportedProjectData',
        data: normalizedData,
        decodedAudioBuffers,
        decodedDurabilitySources,
        decodedFreezeProjectIds,
        outgoingProject,
        shouldProceed,
        transaction: transaction ?? runProjectLoadTransaction(),
    });
    if (result.status !== 'committed') {
        return false;
    }
    await forgetPreviousProjectFolder(
        normalizedData.meta.projectId,
        'Project imported, but this browser could not update its startup folder.'
    );
    return true;
}
