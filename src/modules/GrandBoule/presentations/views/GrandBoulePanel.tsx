import { type ReactElement } from 'react';

import { GrandBouleControls } from '../components/GrandBouleControls';
import { GrandBouleVisualizationControls } from '../components/GrandBouleVisualizations';

import {
    GrandBouleEditorTabs,
    GrandBouleMixCard,
    GrandBoulePresetBar,
    GrandBouleRadiationCard,
    GrandBouleVisualizationArea,
    GrandBouleVoicingCard,
} from './GrandBoulePanelSections';
import { useGrandBoulePanel } from './useGrandBoulePanel';

export const GrandBoulePanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useGrandBoulePanel(deviceId);
    return (
        <GrandBouleControls>
            <GrandBoulePresetBar panel={panel} />
            <GrandBouleVisualizationControls
                visualizationId={panel.visualizationId}
                engineReady={panel.engineReady}
                openVisualizations={panel.openVisualizations}
                pianoPreviewHeld={panel.pianoPreviewHeld}
                onToggleVisualization={panel.toggleVisualization}
            />
            <div className="grid gap-2 @[26rem]:grid-cols-3">
                <GrandBouleMixCard panel={panel} />
                <GrandBouleRadiationCard panel={panel} />
                <GrandBouleVoicingCard panel={panel} />
            </div>
            <GrandBouleEditorTabs panel={panel} />
            <GrandBouleVisualizationArea panel={panel} />
        </GrandBouleControls>
    );
};
