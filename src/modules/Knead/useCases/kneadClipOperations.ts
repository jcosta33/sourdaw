import { type ClipKneadState } from '#/modules/Arrangement/stores';

type Operations = {
    updateAudio: (
        clipId: string,
        update:
            | {
                  kind: 'render';
                  expectedFileId: string | undefined;
                  expectedAudioBufferId: string | undefined;
                  fileId: string | undefined;
                  audioBufferId: string;
              }
            | {
                  kind: 'restore';
                  fileId: string | null;
                  audioBufferId: string | null | undefined;
                  assetHash: string | null | undefined;
              }
    ) => boolean;
    updateState: (clipId: string, state: ClipKneadState) => boolean;
    /** Why Arrangement protects the clip from writes, or null. */
    findWriteRefusal: (clipId: string) => string | null;
    captureRootIdentity: () => string;
};
let registered: Operations | null = null;

/** Composition supplies Arrangement's narrow operations without a module cycle. */
export const kneadClipOperations = {
    configure(operations: Operations): void {
        if (registered === null) {
            registered = operations;
            return;
        }
        if (
            registered.updateAudio !== operations.updateAudio ||
            registered.updateState !== operations.updateState ||
            registered.findWriteRefusal !== operations.findWriteRefusal ||
            registered.captureRootIdentity !== operations.captureRootIdentity
        ) {
            throw new Error('kneadClipOperations.configure: operations differ from the registered ones');
        }
    },
    read(caller: string): Operations {
        if (registered === null) {
            throw new Error(
                `${caller}: Knead clip operations are not registered; call registerSupportingServicePorts() from #/app/registerSupportingServicePorts`
            );
        }
        return registered;
    },
};
