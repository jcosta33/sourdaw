import { type captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

export const loopStationRuntimeRoot: {
    current?: ReturnType<typeof captureProjectRootIdentity>;
} = {};
