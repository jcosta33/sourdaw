import { closeElasticEditor } from '../useCases/elasticAudio/closeElasticEditor';
import { createHandler } from '#/utils/createHandler';

export const handleCloseElasticEditor = createHandler<'closeElasticEditor'>({
    execute: () => {
        closeElasticEditor();
    },
    describe: () => ({ label: 'Close Elastic Editor' }),
    undoable: false,
});
