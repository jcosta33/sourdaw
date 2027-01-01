import { hasBrowserSaveFilePicker } from '../../repositories/audioExport/browserSaveFilePicker';

/** Whether this browser can open the Save File destination an audio export needs. */
export function isBrowserExportAvailable(): boolean {
    return hasBrowserSaveFilePicker();
}
