import { decodeAudioFileBuffer } from '#/modules/AudioEngine/useCases';
import { importedSampleLibrary, isImportedSampleId } from '#/modules/SampleLibrary/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type usePreviewAudio } from './usePreviewAudio';

type Preview = { library: Pick<ReturnType<typeof usePreviewAudio>['library'], 'begin'> };

export function previewImportedSample(id: string, name: string, preview: Preview): boolean {
    if (!isImportedSampleId(id)) {
        return false;
    }
    const request = preview.library.begin({
        failureMessage: `Could not preview "${name}" from your imported library.`,
    });
    if (!request) {
        return true;
    }
    const start = async (): Promise<void> => {
        try {
            const file = await importedSampleLibrary().read(id);
            if (!request.isCurrent()) {
                return;
            }
            if (!file) {
                request.stop();
                notifyUser(`Could not find "${name}" in your imported library.`, 'error');
                return;
            }
            const buffer = await decodeAudioFileBuffer(file, { shouldContinue: request.isCurrent });
            if (request.isCurrent()) {
                request.play(id, buffer);
            }
        } catch {
            if (!request.isCurrent()) {
                return;
            }
            request.stop();
            notifyUser(`Could not read "${name}" from your imported library.`, 'error');
        }
    };
    void start();
    return true;
}
