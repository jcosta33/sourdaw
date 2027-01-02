import { readFileBytes } from '#/utils/desktopBridge';
import { basename_from_path } from '#/utils/path-basename';

function copyBytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return buffer;
}

/** Reads a desktop filesystem path already granted to the native host into a browser `File`. */
export async function readNativeFile(filePath: string): Promise<File> {
    const bytes = await readFileBytes({ path: filePath });
    const name = basename_from_path(filePath);
    return new File([copyBytesToArrayBuffer(bytes)], name);
}
