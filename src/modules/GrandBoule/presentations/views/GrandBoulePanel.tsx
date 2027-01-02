import { type ReactElement } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';

import { GrandBouleControls } from '../components/GrandBouleControls';
import { GrandBouleStringsScreen } from '../components/GrandBouleStringsScreen';

import { GrandBouleControllerTab } from './GrandBouleControllerTab';
import { GrandBoulePanelHeader } from './GrandBoulePanelHeader';
import { type EditorSection } from './grandBoulePanelModel';
import { GrandBoulePerNoteTab } from './GrandBoulePerNoteTab';
import { GrandBoulePianoLeftColumn } from './GrandBoulePianoLeftColumn';
import { GrandBoulePianoRightColumn } from './GrandBoulePianoRightColumn';
import { useGrandBoulePanel } from './useGrandBoulePanel';

function tabPanelId(panelId: string, activeTab: EditorSection, section: EditorSection): string {
    if (activeTab === section) {
        return panelId;
    }
    return `${panelId}-${section}`;
}

export const GrandBoulePanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useGrandBoulePanel(deviceId);
    const pianoPanelClass = panel.editorSection === 'piano' ? 'grand-boule-piano' : 'hidden';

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
                className={pianoPanelClass}
            >
                <GrandBoulePianoLeftColumn panel={panel} />
                <div className="grand-boule-col-center">
                    <GrandBouleStringsScreen
                        deviceId={panel.deviceId}
                        activeNotes={panel.activeNotes}
                        lastNote={panel.lastNote}
                        engineReady={panel.engineReady}
                        stretchAmount={panel.config.stretchAmount}
                        temperament={panel.temperament}
                        sustain={panel.pedals.sustain}
                        sustainThreshold={panel.midiCalibration.sustainThreshold}
                        analyser={panel.analyser}
                        sampleRate={panel.engineSampleRate}
                        onPreviewNote={panel.handlePreviewNote}
                        onPreviewHoldChange={panel.setPianoPreviewHeld}
                        isVisible={panel.editorSection === 'piano'}
                    />
                </div>
                <GrandBoulePianoRightColumn panel={panel} />
            </div>
            <div
                id={tabPanelId(panel.panelId, panel.editorSection, 'controller')}
                role="tabpanel"
                aria-labelledby={getDawTabId(panel.editorSectionId, 'controller')}
                hidden={panel.editorSection !== 'controller'}
            >
                <GrandBouleControllerTab panel={panel} />
            </div>
            <div
                id={tabPanelId(panel.panelId, panel.editorSection, 'per-note')}
                role="tabpanel"
                aria-labelledby={getDawTabId(panel.editorSectionId, 'per-note')}
                hidden={panel.editorSection !== 'per-note'}
            >
                <GrandBoulePerNoteTab panel={panel} isVisible={panel.editorSection === 'per-note'} />
            </div>
        </GrandBouleControls>
    );
};
