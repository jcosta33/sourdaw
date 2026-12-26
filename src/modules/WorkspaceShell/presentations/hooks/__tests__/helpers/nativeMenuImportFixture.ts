import { createCrc32 } from '#/infra/archive/crc32';
import { extractSha256Hex, hashBytesSha256 } from '#/infra/archive/contentHash';
import { createStreamingStoreZipWriter } from '#/infra/archive/createStreamingStoreZipWriter';

export const ordinaryProject = await projectFile(
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'Ordinary mix',
    1_700_000_000_000
);
export const predecessorProject = await projectFile(
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    'Ready predecessor',
    1_699_999_999_999
);

const retainedName = `${'A'.repeat(254)}😀Ω`;
const hostileName = `${String.fromCharCode(1)}${'A'.repeat(127)}${String.fromCharCode(159)}${'A'.repeat(127)}😀\nΩ${'tail'.repeat(2500)}`;

export const hostileProject = await projectFile('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', hostileName, 1_700_000_000_001);
export const expectedHostileShellName = retainedName;

async function projectFile(projectId: string, name: string, createdAt: number) {
    const data = {
        version: 2,
        meta: {
            projectId,
            name,
            createdAt,
            updatedAt: createdAt,
            keyRoot: 0,
            scaleName: 'chromatic',
            tuning: {
                name: 'Equal Temperament',
                frequencies: Array.from({ length: 128 }, (_, index) => 440 * 2 ** ((index - 69) / 12)),
            },
        },
        arrangement: { tracks: [], selectedTrackId: null },
    };
    const encoder = new TextEncoder();
    const snapshotBytes = encoder.encode(JSON.stringify(data));
    const contentHash = hashBytesSha256(snapshotBytes);
    const snapshotPath = `snapshot.${extractSha256Hex(contentHash)}.json`;
    const manifest = {
        format: 'sourdaw-portable-v1',
        version: 1,
        projectId,
        snapshot: { path: snapshotPath, contentHash, byteLength: snapshotBytes.byteLength },
        assets: [],
        missingBufferIds: [],
        originalMedia: [],
        unavailableOriginals: [],
    };
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const zip = createStreamingStoreZipWriter({
        sink: (chunk) => {
            chunks.push(chunk);
        },
    });
    const writeEntry = async (path: string, bytes: Uint8Array<ArrayBuffer>) => {
        const crc = createCrc32();
        crc.update(bytes);
        await zip.beginEntry({ path, byteLength: bytes.byteLength, crc32: crc.digest() });
        await zip.write(bytes);
        await zip.endEntry();
    };
    await writeEntry(snapshotPath, snapshotBytes);
    await writeEntry('manifest.json', encoder.encode(JSON.stringify(manifest)));
    await zip.finish();
    const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return { data, bytes };
}
