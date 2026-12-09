import { createHandler } from '#/utils/createHandler';

import { setAuditionOutput } from '../../useCases/controlRoom/setAuditionOutput';

export const handleSetAuditionOutput = createHandler<'setAuditionOutput'>({
    execute: (action) => {
        setAuditionOutput(action.payload.destination);
    },
    describe: () => ({ label: 'Set Audition Output' }),
    undoable: false,
});
