import { formatContentAddressedWavPath, hashBytesSha256 } from '#/infra/archive/contentHash';
import { captureCachedAudioBuffersForExport, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { audioBufferToWav } from '#/modules/AudioRendering/useCases';
import { buildProjectData } from '#/modules/Project/useCases';

import { buildDawProjectZip } from './buildDawProjectZip';
import { collectDawProjectExportOmissions } from './collectDawProjectExportOmissions';
import { type ProjectData } from './projectDataContract';
import { serializeMetadataXml } from './serializeMetadataXml';
import { type DawProjectAudioMetadata, serializeProjectXml } from './serializeProjectXml';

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
    omittedFeatures: string[];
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

const CHANNEL_SLICE_FRAMES = 65_536;

async function materializeAudioBufferFromSource(
    source: Awaited<ReturnType<typeof captureCachedAudioBuffersForExport>>[string]
): Promise<AudioBuffer> {
    const channels: Float32Array<ArrayBuffer>[] = [];
    for (let channel = 0; channel < source.numberOfChannels; channel += 1) {
        const channelData = new Float32Array(new ArrayBuffer(source.length * Float32Array.BYTES_PER_ELEMENT));
        for (let startFrame = 0; startFrame < source.length; startFrame += CHANNEL_SLICE_FRAMES) {
            const frameCount = Math.min(CHANNEL_SLICE_FRAMES, source.length - startFrame);
            const slice = await source.readChannelSlice(channel, startFrame, frameCount);
            if (slice.length !== frameCount) {
                throw new Error(
                    `Evicted audio channel ${String(channel)} returned ${String(slice.length)} frames; expected ${String(frameCount)}`
                );
            }
            channelData.set(slice, startFrame);
        }
        channels.push(channelData);
    }
    return {
        sampleRate: source.sampleRate,
        numberOfChannels: source.numberOfChannels,
        length: source.length,
        duration: source.length / source.sampleRate,
        getChannelData(channel: number): Float32Array<ArrayBuffer> {
            const data = channels[channel];
            if (!data) {
                throw new Error(`Missing materialized audio channel ${String(channel)}`);
            }
            return data;
        },
        copyFromChannel(destination: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset = 0): void {
            const data = channels[channelNumber];
            if (!data) {
                throw new Error(`Missing materialized audio channel ${String(channelNumber)}`);
            }
            destination.set(data.subarray(bufferOffset, bufferOffset + destination.length));
        },
        copyToChannel(data: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset = 0): void {
            const target = channels[channelNumber];
            if (!target) {
                throw new Error(`Missing materialized audio channel ${String(channelNumber)}`);
            }
            target.set(data, bufferOffset);
        },
    };
}

async function encodeBufferToWav24(buffer: AudioBuffer): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await audioBufferToWav(buffer, 24, undefined, { mode: 'none' }));
}

async function encodeCapturedBufferToWav(
    source: Awaited<ReturnType<typeof captureCachedAudioBuffersForExport>>[string]
): Promise<Uint8Array<ArrayBuffer>> {
    const buffer = await materializeAudioBufferFromSource(source);
    return encodeBufferToWav24(buffer);
}

export async function exportDawProject(): ExportDawProjectOutput {
    const built = await buildProjectData({ includeAudioBuffers: false });
    if (!built) {
        throw new Error('Cannot export DAWproject: project state is not fully loaded.');
    }
    const projectData = built.data;

    const bufferIds = collectAudioBufferIds(projectData);
    const audioPathByBufferId = new Map<string, string>();
    const audioMetadataByBufferId = new Map<string, DawProjectAudioMetadata>();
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
        let metadata: DawProjectAudioMetadata;
        if (resident) {
            wavBytes = await encodeBufferToWav24(resident);
            metadata = {
                channels: resident.numberOfChannels,
                sampleRate: resident.sampleRate,
                duration: resident.duration,
            };
        } else {
            const evicted = capturedEvicted[id];
            if (!evicted) {
                missingAudioCount++;
                continue;
            }
            wavBytes = await encodeCapturedBufferToWav(evicted);
            metadata = {
                channels: evicted.numberOfChannels,
                sampleRate: evicted.sampleRate,
                duration: evicted.length / evicted.sampleRate,
            };
        }
        const contentHash = hashBytesSha256(wavBytes);
        const relativePath = formatContentAddressedWavPath('audio', contentHash);
        if (!audioFiles.has(relativePath)) {
            audioFiles.set(relativePath, wavBytes);
        }
        audioPathByBufferId.set(id, relativePath);
        audioMetadataByBufferId.set(id, metadata);
    }

    const projectXml = serializeProjectXml({
        project: projectData,
        audioPathByBufferId,
        audioMetadataByBufferId,
    });

    const omittedFeatures = collectDawProjectExportOmissions(projectData);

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
    return { bytes, fileName, missingAudioCount, omittedFeatures };
}
