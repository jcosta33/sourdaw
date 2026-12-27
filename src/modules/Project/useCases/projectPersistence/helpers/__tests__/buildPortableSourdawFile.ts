import { concatBundleChunks } from '../../../../__tests__/portableBundleTestHelper';
import { type ProjectData } from '../../../../models/ProjectData';
import {
    writePortableProjectBundle,
    type PortableAudioExportSource,
} from '../../../../repositories/project/portableProjectBundleWriter';
import { collectProjectAllBufferIds } from '../collectProjectAllBufferIds';
import { collectProjectOriginalHashes } from '../collectProjectOriginalHashes';

import type { HydratableProjectData } from '../isHydratableProjectData';

export async function buildPortableSourdawFile(
    data: HydratableProjectData,
    options: {
        name?: string;
        projectId?: string;
        audioBuffers?: Record<string, PortableAudioExportSource>;
        originalMedia?: ReadonlyMap<string, Blob>;
        unavailableOriginals?: readonly string[];
        rootDocumentBytes?: Uint8Array | null;
    } = {}
): Promise<File> {
    const projectId = options.projectId ?? data.meta.projectId ?? 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
    const audioBuffers = options.audioBuffers ?? {};
    const allBufferIds = collectProjectAllBufferIds(data);
    const missingBufferIds = allBufferIds.filter((id) => !(id in audioBuffers));
    const originalMedia = options.originalMedia ?? new Map<string, Blob>();
    const unavailableOriginals =
        options.unavailableOriginals ?? collectProjectOriginalHashes(data).filter((hash) => !originalMedia.has(hash));
    const snapshot = {
        ...data,
        meta: { ...data.meta, projectId },
    } as ProjectData;

    const chunks: Uint8Array<ArrayBuffer>[] = [];
    await writePortableProjectBundle({
        projectId,
        snapshot,
        audioBuffers,
        missingBufferIds,
        originalMedia,
        unavailableOriginals,
        rootDocumentBytes: options.rootDocumentBytes ?? null,
        sink: (chunk) => {
            chunks.push(chunk);
        },
    });
    return new File([concatBundleChunks(chunks)], options.name ?? 'song.sourdaw', {
        type: 'application/octet-stream',
    });
}
