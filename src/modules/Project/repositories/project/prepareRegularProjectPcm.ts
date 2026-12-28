import { readProjectPcmChannel, type ProjectFileSnapshot, type ProjectPcmFile } from './readProjectPcmChannel';

type RegularPcmEntry = { bufferId: string; sampleRate: number; channels: ProjectPcmFile[] };
type OpenChannel = (entry: ProjectPcmFile, checkCurrent: () => void) => Promise<ProjectFileSnapshot>;

export type ProjectPcmDurabilitySource = {
    channelBytes: number;
    numberOfChannels: number;
    sampleRate: number;
    readChannel: (
        channel: number,
        isCurrent: () => boolean,
        write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>
    ) => Promise<void>;
};

export class ProjectPcmDestinationError extends Error {}

export async function prepareRegularProjectPcm(
    entry: RegularPcmEntry,
    byteLength: number,
    checkCurrent: () => void,
    dependencies: {
        createBuffer: (channels: number, length: number, sampleRate: number) => AudioBuffer;
        openChannel: OpenChannel;
        defer?: boolean;
    }
): Promise<{ buffer: AudioBuffer | undefined; durabilitySource: ProjectPcmDurabilitySource }> {
    const { createBuffer, openChannel } = dependencies;
    const length = byteLength / Float32Array.BYTES_PER_ELEMENT;
    if (!Number.isSafeInteger(length) || length <= 0) {
        throw new Error(`Project directory PCM has invalid length: ${entry.bufferId}`);
    }
    let buffer: AudioBuffer | undefined;
    for (const [index, channel] of entry.channels.entries()) {
        const file = await openChannel(channel, checkCurrent);
        if (dependencies.defer) {
            let onFirstWindow: (() => void) | undefined;
            if (index === 0) {
                onFirstWindow = () => {
                    if (length > 0xffff_ffff) {
                        throw new ProjectPcmDestinationError('Project PCM length exceeds the AudioBuffer frame limit');
                    }
                    try {
                        createBuffer(entry.channels.length, 1, entry.sampleRate);
                    } catch (error) {
                        throw new ProjectPcmDestinationError('Could not prepare a project PCM buffer', {
                            cause: error,
                        });
                    }
                };
            }
            await readProjectPcmChannel(file, channel, checkCurrent, { requireBounded: true, onFirstWindow });
            continue;
        }
        await readProjectPcmChannel(file, channel, checkCurrent, {
            copy: (frames, startFrame) => {
                try {
                    buffer ??= createBuffer(entry.channels.length, length, entry.sampleRate);
                    buffer.copyToChannel(frames, index, startFrame);
                } catch (error) {
                    throw new ProjectPcmDestinationError('Could not prepare a resident project PCM buffer', {
                        cause: error,
                    });
                }
            },
        });
    }
    if (!buffer && !dependencies.defer) {
        throw new Error(`Project directory PCM has no samples: ${entry.bufferId}`);
    }
    return { buffer, durabilitySource: createPcmDurabilitySource(entry, byteLength, openChannel) };
}

function createPcmDurabilitySource(
    entry: RegularPcmEntry,
    channelBytes: number,
    openChannel: OpenChannel
): ProjectPcmDurabilitySource {
    return {
        channelBytes,
        numberOfChannels: entry.channels.length,
        sampleRate: entry.sampleRate,
        async readChannel(index, isCurrent, write) {
            const channel = entry.channels[index];
            if (!channel) {
                throw new Error(`Project PCM channel is unavailable: ${entry.bufferId}`);
            }
            function checkCurrent(): void {
                if (!isCurrent()) {
                    throw new Error('Project PCM durability was superseded');
                }
            }
            checkCurrent();
            const file = await openChannel(channel, checkCurrent);
            checkCurrent();
            // The sink must stage these bytes provisionally until this full-channel
            // digest succeeds. The reader holds its shared window turn across writes.
            await readProjectPcmChannel(file, channel, checkCurrent, { boundedWrite: write });
            checkCurrent();
        },
    };
}
