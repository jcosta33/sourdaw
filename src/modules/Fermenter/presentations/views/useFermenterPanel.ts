import { useId, useRef, useState } from 'react';

import { type FermenterSection } from '../components/SectionNav';

import { useFermenterPatchSession } from './useFermenterPatchSession';
import { useFermenterUserPatches } from './useFermenterUserPatches';

export function useFermenterPanel(deviceId: string) {
    const patches = useFermenterUserPatches();
    const session = useFermenterPatchSession(deviceId, patches.userPatches);
    const [section, setSection] = useState<FermenterSection>('osc');
    const sectionId = useId();
    const sectionTabIdPrefix = `fermenter-${sectionId}-section`;
    const sectionPanelId = `fermenter-${sectionId}-panel`;
    const presetsId = useId();
    const presetsRef = useRef<HTMLElement>(null);

    return {
        deviceId,
        ...patches,
        ...session,
        section,
        setSection,
        sectionId,
        sectionTabIdPrefix,
        sectionPanelId,
        presetsId,
        presetsRef,
    };
}

export type FermenterPanelModel = ReturnType<typeof useFermenterPanel>;
