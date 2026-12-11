import { readProjectPcmChannel, type ProjectFileSnapshot, type ProjectPcmFile } from './readProjectPcmChannel';

type RegularPcmEntry = { bufferId: string; sampleRate: number; channels: ProjectPcmFile[] };
type OpenChannel = (entry: ProjectPcmFile, checkCurrent: () => void) => Promise<ProjectFileSnapshot>;

export type ProjectPcmDurabilitySource = {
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
    }
): Promise<{ buffer: AudioBuffer; durabilitySource: ProjectPcmDurabilitySource }> {
    const { createBuffer, openChannel } = dependencies;
    let buffer: AudioBuffer | undefined;
    for (const [index, channel] of entry.channels.entries()) {
        const file = await openChannel(channel, checkCurrent);
        await readProjectPcmChannel(file, channel, checkCurrent, {
            copy: (frames, startFrame) => {
                try {
                    buffer ??= createBuffer(
                        entry.channels.length,
                        byteLength / Float32Array.BYTES_PER_ELEMENT,
                        entry.sampleRate
                    );
                    buffer.copyToChannel(frames, index, startFrame);
                } catch (error) {
                    throw new ProjectPcmDestinationError('Could not prepare a resident project PCM buffer', {
                        cause: error,
                    });
                }
            },
        });
    }
    if (!buffer) {
        throw new Error(`Project directory PCM has no samples: ${entry.bufferId}`);
    }
    return { buffer, durabilitySource: createPcmDurabilitySource(entry, openChannel) };
}

function createPcmDurabilitySource(entry: RegularPcmEntry, openChannel: OpenChannel): ProjectPcmDurabilitySource {
    return {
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
