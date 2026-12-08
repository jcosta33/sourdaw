import { clapAuxReturnStore } from '#/modules/Routing/stores';

import { createExportError } from '../../errors/ExportError';

import { type OfflineRenderProjectSource } from './OfflineRenderSource';

export function refuseUnsupportedClapAuxReturn(project?: OfflineRenderProjectSource): void {
    if (project ? project.clapAuxReturn : clapAuxReturnStore.value?.route) {
        throw createExportError(
            'Audio export cannot include the CLAP auxiliary return. Disconnect it in the receiving Bus input before exporting.'
        );
    }
}
