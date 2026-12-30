import { createHandler } from '#/utils/createHandler';

import { setElasticSensitivity } from '../useCases/elasticAudio/setElasticSensitivity';

export const handleElasticSetSensitivity = createHandler<'elasticSetSensitivity'>({
    execute: async (a, context) => {
        await setElasticSensitivity(a.payload.sensitivity, context?.signal);
    },
    describe: () => ({ label: 'Set Elastic Sensitivity' }),
    executionKind: 'runtime',
    undoable: false,
});
