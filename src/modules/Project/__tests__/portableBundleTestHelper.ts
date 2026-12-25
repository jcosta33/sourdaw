import {
    blobToRandomAccessZipSource,
    readRandomAccessZip,
    type RandomAccessZipReader,
} from '#/infra/archive/readRandomAccessZip';

import { type PortableBundleByteSink, type PortableProjectManifest } from '../models/PortableProjectBundle';
import { type ProjectData } from '../models/ProjectData';

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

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
    const manifest = JSON.parse(TEXT_DECODER.decode(manifestBytes)) as PortableProjectManifest;
    const snapshotBytes = await zip.readEntryBytes(manifest.snapshot.path);
    const snapshot = JSON.parse(TEXT_DECODER.decode(snapshotBytes)) as ProjectData;
    return { bytes: owned, manifest, snapshot, entryOrder: zip.entryOrder, zip };
}

export async function readPortableBundleBlob(blob: Blob): Promise<CapturedPortableBundle> {
    const zip = await readRandomAccessZip(blobToRandomAccessZipSource(blob));
    const manifestBytes = await zip.readEntryBytes('manifest.json');
    const manifest = JSON.parse(TEXT_DECODER.decode(manifestBytes)) as PortableProjectManifest;
    const snapshotBytes = await zip.readEntryBytes(manifest.snapshot.path);
    const snapshot = JSON.parse(TEXT_DECODER.decode(snapshotBytes)) as ProjectData;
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
