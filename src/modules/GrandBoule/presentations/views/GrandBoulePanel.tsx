import { type ReactElement } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';

import { GrandBouleControls } from '../components/GrandBouleControls';
import { GrandBouleStringsScreen } from '../components/GrandBouleStringsScreen';

import { GrandBoulePanelHeader } from './GrandBoulePanelHeader';
import { type EditorSection } from './grandBoulePanelModel';
import {
    GrandBouleCalibrationSection,
    GrandBouleMixCard,
    GrandBouleMorphSection,
    GrandBoulePerformanceSection,
    GrandBoulePerNoteSection,
    GrandBouleRadiationCard,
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
    const pianoPanelClass =
        panel.editorSection === 'piano'
            ? [
                  'grid min-w-0 grid-cols-1 items-start gap-4',
                  '@[70rem]:grid-cols-[minmax(0,1fr)_640px_minmax(0,1fr)] @[70rem]:gap-[24px]',
              ].join(' ')
            : 'hidden';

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
                <div className="grid min-w-0 gap-2">
                    <GrandBouleVoicingCard panel={panel} />
                    <GrandBoulePerformanceSection panel={panel} />
                    <GrandBouleMorphSection panel={panel} />
                </div>
                <div className="flex min-w-0 justify-center">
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
                    />
                </div>
                <div className="grid min-w-0 gap-2">
                    <GrandBouleRadiationCard panel={panel} />
                    <GrandBouleMixCard panel={panel} />
                </div>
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
