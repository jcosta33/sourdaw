import {
    blobToRandomAccessZipSource,
    readRandomAccessZip,
    type RandomAccessZipReader,
} from '#/infra/archive/readRandomAccessZip';

import { type PortableBundleByteSink, type PortableProjectManifest } from '../models/PortableProjectBundle';
import { parsePortableProjectManifest } from '../models/PortableProjectManifestParser';
import { type ProjectData } from '../models/ProjectData';
import { writePortableProjectBundle } from '../repositories/project/portableProjectBundleWriter';

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

function parseSnapshotJson(bytes: Uint8Array): ProjectData {
    const parsed: unknown = JSON.parse(TEXT_DECODER.decode(bytes));
    if (typeof parsed !== 'object' || parsed === null || !('meta' in parsed) || !('arrangement' in parsed)) {
        throw new Error('Portable bundle snapshot is not a valid ProjectData object');
    }
    return parsed as ProjectData;
}

export type CapturedPortableBundle = {
    bytes: Uint8Array<ArrayBuffer>;
    manifest: PortableProjectManifest;
    snapshot: ProjectData;
    entryOrder: readonly string[];
    zip: RandomAccessZipReader;
};

export function concatBundleChunks(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const merged = new Uint8Array(new ArrayBuffer(total));
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

export async function readPortableBundleBytes(bytes: Uint8Array): Promise<CapturedPortableBundle> {
    const owned = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    owned.set(bytes);
    const zip = await readRandomAccessZip({
        size: owned.byteLength,
        slice: async (start, end) => owned.slice(start, end),
    });
    const manifestBytes = await zip.readEntryBytes('manifest.json');
    const manifestRaw: unknown = JSON.parse(TEXT_DECODER.decode(manifestBytes));
    const manifest = parsePortableProjectManifest(manifestRaw);
    const snapshotBytes = await zip.readEntryBytes(manifest.snapshot.path);
    const snapshot = parseSnapshotJson(snapshotBytes);
    return { bytes: owned, manifest, snapshot, entryOrder: zip.entryOrder, zip };
}

export async function readPortableBundleBlob(blob: Blob): Promise<CapturedPortableBundle> {
    const zip = await readRandomAccessZip(blobToRandomAccessZipSource(blob));
    const manifestBytes = await zip.readEntryBytes('manifest.json');
    const manifestRaw: unknown = JSON.parse(TEXT_DECODER.decode(manifestBytes));
    const manifest = parsePortableProjectManifest(manifestRaw);
    const snapshotBytes = await zip.readEntryBytes(manifest.snapshot.path);
    const snapshot = parseSnapshotJson(snapshotBytes);
    const raw = new Uint8Array(await blob.arrayBuffer());
    return { bytes: raw, manifest, snapshot, entryOrder: zip.entryOrder, zip };
}

export async function captureWrittenPortableBundle(
    writeBundle: (sink: PortableBundleByteSink, checkContinue: () => void) => Promise<void>
): Promise<CapturedPortableBundle> {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    await writeBundle(
        (chunk) => {
            chunks.push(chunk);
        },
        () => undefined
    );
    return readPortableBundleBytes(concatBundleChunks(chunks));
}

export function capturePortableProjectBundle(
    input: Omit<Parameters<typeof writePortableProjectBundle>[0], 'sink' | 'checkContinue'>
): Promise<CapturedPortableBundle> {
    return captureWrittenPortableBundle(async (sink, checkContinue) => {
        await writePortableProjectBundle({ ...input, sink, checkContinue });
    });
}
