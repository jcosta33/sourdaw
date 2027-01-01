import { type ReactElement } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';

import { GrandBouleControls } from '../components/GrandBouleControls';
import { GrandBouleVisualizationControls } from '../components/GrandBouleVisualizations';

import { GrandBoulePanelHeader } from './GrandBoulePanelHeader';
import { type EditorSection } from './grandBoulePanelModel';
import {
    GrandBouleCalibrationSection,
    GrandBouleMixCard,
    GrandBoulePerNoteSection,
    GrandBouleRadiationCard,
    GrandBouleVisualizationArea,
    GrandBouleVoicingCard,
} from './GrandBoulePanelSections';
import { useGrandBoulePanel } from './useGrandBoulePanel';

function tabPanelId(panelId: string, activeTab: EditorSection, section: EditorSection): string {
    if (activeTab === section) {
        return panelId;
    }
    return `${panelId}-${section}`;
}

export const GrandBoulePanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useGrandBoulePanel(deviceId);

    return (
        <GrandBouleControls>
            <GrandBoulePanelHeader
                presets={panel.presets}
                matchingPresetId={panel.matchingPresetId}
                engineReady={panel.engineReady}
                activeTab={panel.editorSection}
                tabsId={panel.editorSectionId}
                panelId={panel.panelId}
                onSelectPreset={panel.actions.loadPreset}
                onPanic={panel.actions.panic}
                onSelectTab={panel.setEditorSection}
            />
            <div
                id={tabPanelId(panel.panelId, panel.editorSection, 'piano')}
                role="tabpanel"
                aria-labelledby={getDawTabId(panel.editorSectionId, 'piano')}
                hidden={panel.editorSection !== 'piano'}
                className={panel.editorSection === 'piano' ? 'grid gap-2' : 'hidden'}
            >
                <GrandBouleVisualizationControls
                    visualizationId={panel.visualizationId}
                    openVisualizations={panel.openVisualizations}
                    pianoPreviewHeld={panel.pianoPreviewHeld}
                    onToggleVisualization={panel.toggleVisualization}
                />
                <div className="grid gap-2 @[26rem]:grid-cols-3">
                    <GrandBouleMixCard panel={panel} />
                    <GrandBouleRadiationCard panel={panel} />
                    <GrandBouleVoicingCard panel={panel} />
                </div>
                <GrandBouleVisualizationArea panel={panel} />
            </div>
            <div
                id={tabPanelId(panel.panelId, panel.editorSection, 'controller')}
                role="tabpanel"
                aria-labelledby={getDawTabId(panel.editorSectionId, 'controller')}
                hidden={panel.editorSection !== 'controller'}
            >
                <GrandBouleCalibrationSection panel={panel} />
            </div>
            <div
                id={tabPanelId(panel.panelId, panel.editorSection, 'per-note')}
                role="tabpanel"
                aria-labelledby={getDawTabId(panel.editorSectionId, 'per-note')}
                hidden={panel.editorSection !== 'per-note'}
            >
                <GrandBoulePerNoteSection panel={panel} />
            </div>
        </GrandBouleControls>
    );
};
