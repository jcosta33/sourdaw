import { type ReactElement } from 'react';

import { DawUnlitWindow } from '#/components/daw/DawUnlitWindow';

import { ProjectLoadingPanel } from '../../components/ProjectLoadingPanel';
import { UnlitTitleStrip } from '../Transport/UnlitTitleStrip';

export const LaunchLoadingView = ({ loadingName }: { loadingName: string }): ReactElement => (
    <div role="status" className="h-full">
        <DawUnlitWindow titleStrip={<UnlitTitleStrip />}>
            <ProjectLoadingPanel projectName={loadingName} preparing />
        </DawUnlitWindow>
    </div>
);
