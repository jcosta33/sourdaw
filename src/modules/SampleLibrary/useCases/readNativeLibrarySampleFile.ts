import { inject } from '#/infra/di/inject';
import { basename_from_path } from '#/utils/path-basename';

import { joinNativeSamplePath } from '../models/NativeSamplePath';
import { readNativeAudioFileBytes } from '../repositories/readNativeAudioFileBytes';

type ReadNativeLibrarySampleFileInput = {
    rootPath: string;
    relativePath: string;
    fallbackName: string;
};

type ReadNativeLibrarySampleFileOutput = Promise<File>;

export const readNativeLibrarySampleFile = inject({ readNativeAudioFileBytes })(
    ({ readNativeAudioFileBytes }) =>
        async function readNativeLibrarySampleFile({
            rootPath,
            relativePath,
            fallbackName,
        }: ReadNativeLibrarySampleFileInput): ReadNativeLibrarySampleFileOutput {
            const absolutePath = joinNativeSamplePath(rootPath, relativePath);
            const bytes = await readNativeAudioFileBytes({ path: absolutePath });
            const fileName = basename_from_path(relativePath) || fallbackName;
            const fileBuffer = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(fileBuffer).set(bytes);

            return new File([fileBuffer], fileName);
        }
);
