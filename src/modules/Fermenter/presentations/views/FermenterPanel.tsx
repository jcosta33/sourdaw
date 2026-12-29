import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';

import { SectionNav } from '../components/SectionNav';

import {
    FermenterInspector,
    FermenterMacroRig,
    FermenterPatchHeader,
    FermenterPresetBench,
} from './FermenterPanelSections';
import { useFermenterPanel } from './useFermenterPanel';

export { randomizeFermenterPatch as randomizePatch } from '../../useCases/randomizeFermenterPatch';

export const FermenterPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useFermenterPanel(deviceId);

    return (
        <Stack className="fermenter-faceplate h-full min-h-0 min-w-0">
            <FermenterPatchHeader panel={panel} />

            <Stack
                as="section"
                aria-label="Fermenter editor controls"
                tabIndex={0}
                className="@container/editor block flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-2 pb-2 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-border-focus"
            >
                <Row align="center" wrap gap={1} className="py-1">
                    <SectionNav
                        active={panel.section}
                        onChange={panel.setSection}
                        idPrefix={panel.sectionTabIdPrefix}
                        panelId={panel.sectionPanelId}
                    />
                </Row>

                <div className="grid grid-cols-1 items-stretch gap-2 @min-[42rem]/editor:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] @min-[68rem]/editor:grid-cols-[minmax(0,1.7fr)_minmax(0,0.73fr)_minmax(0,1fr)]">
                    <FermenterInspector panel={panel} />
                    <FermenterPresetBench panel={panel} />
                    <FermenterMacroRig panel={panel} />
                </div>
            </Stack>
        </Stack>
    );
};
