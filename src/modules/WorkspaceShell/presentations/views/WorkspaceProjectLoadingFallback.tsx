import { type ReactElement } from 'react';

import { ProjectLoadingOverlay } from '../components/ProjectLoadingOverlay';

import { UnlitTitleStrip } from './Transport/UnlitTitleStrip';

export const WorkspaceProjectLoadingFallback = (): ReactElement => {
    return <ProjectLoadingOverlay titleStrip={<UnlitTitleStrip />} />;
};
