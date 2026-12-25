import { formatContentAddressedWavPath, hashBytesSha256 } from '#/infra/archive/contentHash';
import { streamFloat32Wav } from '#/infra/archive/float32WavCodec';
import { captureCachedAudioBuffersForExport, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { audioBufferToWav } from '#/modules/AudioRendering/useCases';
import { buildProjectData } from '#/modules/Project/useCases';

import { buildDawProjectZip } from './buildDawProjectZip';
import { type ProjectData } from './projectDataContract';
import { serializeMetadataXml } from './serializeMetadataXml';
import { serializeProjectXml } from './serializeProjectXml';

export type ExportDawProjectOutput = Promise<{
    bytes: Uint8Array;
    fileName: string;
    /**
     * Clips whose audio could not be bundled because the buffer was not in the
     * cache. They serialize as a `<Clip/>` with no `<Audio>` child, so the
     * destination DAW plays silence there — the caller has to say so (audit
     * M-263). `buildProjectData` cannot supply this: its own
     * `missingBufferCount` is short-circuited to 0 under
     * `includeAudioBuffers: false`, which is how this path calls it.
     */
    missingAudioCount: number;
}>;

function collectAudioBufferIds(project: ProjectData): string[] {
    const ids = new Set<string>();
    for (const track of project.arrangement.tracks) {
        for (const clip of track.clips) {
            if (clip.bufferId) {
                ids.add(clip.bufferId);
            }
        }
    }
    return [...ids];
}

function sanitizeForPath(value: string): string {
    return value.replaceAll(/[^a-zA-Z0-9_-]/g, '_');
}

async function encodeCapturedBufferToWav(
    source: Awaited<ReturnType<typeof captureCachedAudioBuffersForExport>>[string]
): Promise<Uint8Array<ArrayBuffer>> {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let totalBytes = 0;
    await streamFloat32Wav(source, (chunk) => {
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
    });
    const combined = new Uint8Array(new ArrayBuffer(totalBytes));
    let offset = 0;
    for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return combined;
}

export async function exportDawProject(): ExportDawProjectOutput {
    const built = await buildProjectData({ includeAudioBuffers: false });
    if (!built) {
        throw new Error('Cannot export DAWproject: project state is not fully loaded.');
    }
    const projectData = built.data;

    const bufferIds = collectAudioBufferIds(projectData);
    const audioPathByBufferId = new Map<string, string>();
    const audioFiles = new Map<string, Uint8Array>();

    const residentById = new Map<string, AudioBuffer>();
    const evictedIds: string[] = [];
    for (const id of bufferIds) {
        const buffer = getCachedAudioBuffer({ bufferId: id });
        if (buffer) {
            residentById.set(id, buffer);
        } else {
            evictedIds.push(id);
        }
    }

    const capturedEvicted =
        evictedIds.length > 0 ? await captureCachedAudioBuffersForExport({ bufferIds: evictedIds }) : {};

    let missingAudioCount = 0;

    for (const id of bufferIds) {
        const resident = residentById.get(id);
        let wavBytes: Uint8Array<ArrayBuffer>;
        if (resident) {
            wavBytes = new Uint8Array(await audioBufferToWav(resident, 24));
        } else {
            const evicted = capturedEvicted[id];
            if (!evicted) {
                missingAudioCount++;
                continue;
            }
            wavBytes = await encodeCapturedBufferToWav(evicted);
        }
        const contentHash = hashBytesSha256(wavBytes);
        const relativePath = formatContentAddressedWavPath('audio', contentHash);
        if (!audioFiles.has(relativePath)) {
            audioFiles.set(relativePath, wavBytes);
        }
        audioPathByBufferId.set(id, relativePath);
    }

    const projectXml = serializeProjectXml({
        project: projectData,
        audioPathByBufferId,
    });

    const metadataXml = serializeMetadataXml({
        title: projectData.meta.name,
        artist: '',
        comment: '',
    });

    const bytes = buildDawProjectZip({
        projectXml,
        metadataXml,
        audioFiles,
    });

    const fileName = `${sanitizeForPath(projectData.meta.name || 'Sourdaw_Export')}.dawproject`;
    return { bytes, fileName, missingAudioCount };
}
