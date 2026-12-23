import { bytesToBase64 } from '#/utils/base64';

import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { ProjectFileTooLargeError } from '../../../repositories/project/serializeProjectFile';
import { collectProjectOriginalHashes } from '../helpers/collectProjectOriginalHashes';

import type { ProjectData } from '../../../models/ProjectData';

type ProjectOriginalMediaArchive = {
    format: 'sourdaw-original-media-v1';
    assets: Array<{ hash: string; bytes: string }>;
    unavailable: string[];
};

export type ProjectDataWithOriginalMedia = ProjectData & { originalMedia: ProjectOriginalMediaArchive };

/** Encoding bytes already in memory can only fail because the text is longer
 * than this engine holds, so no project file can carry the original (#3778). */
function encodeOriginal(bytes: Uint8Array): string {
    try {
        return bytesToBase64(bytes);
    } catch (error) {
        throw new ProjectFileTooLargeError(error);
    }
}

export async function buildProjectOriginalMediaArchive(
    data: ProjectData,
    shouldContinue: () => boolean
): Promise<ProjectDataWithOriginalMedia> {
    const projectId = data.meta.projectId;
    if (!projectId) {
        throw new Error('Project export has no stable project identity');
    }
    const hashes = collectProjectOriginalHashes(data);
    if (hashes.length === 0) {
        return { ...data, originalMedia: { format: 'sourdaw-original-media-v1', assets: [], unavailable: [] } };
    }
    const originals = await projectOriginalMediaPort.capture(projectId, hashes, shouldContinue);
    const assets: ProjectOriginalMediaArchive['assets'] = [];
    for (const [hash, blob] of originals.media) {
        if (!shouldContinue()) {
            throw new Error('Project changed during original media export');
        }
        assets.push({ hash, bytes: encodeOriginal(new Uint8Array(await blob.arrayBuffer())) });
    }
    if (!shouldContinue()) {
        throw new Error('Project changed during original media export');
    }
    return {
        ...data,
        originalMedia: { format: 'sourdaw-original-media-v1', assets, unavailable: originals.unavailable },
    };
}
