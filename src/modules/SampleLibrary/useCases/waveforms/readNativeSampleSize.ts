import { joinNativeSamplePath } from '../../models/NativeSamplePath';
import { readNativeDirectory } from '../../repositories/readNativeDirectory';

/** A sample's size as its folder lists it, which reads none of the file; nothing when the folder lists none. */
export async function readNativeSampleSize(rootPath: string, relativePath: string): Promise<number | undefined> {
    const parts = relativePath.split(/[\\/]+/).filter((part) => part.length > 0);
    const fileName = parts.pop();

    // The root is listed as it is written: trimming a drive root would name another folder.
    let folderPath = rootPath;
    if (parts.length > 0) {
        folderPath = joinNativeSamplePath(rootPath, parts.join('/'));
    }

    const entries = await readNativeDirectory({ path: folderPath });
    return entries.find((entry) => !entry.isDirectory && entry.name === fileName)?.sizeBytes;
}
