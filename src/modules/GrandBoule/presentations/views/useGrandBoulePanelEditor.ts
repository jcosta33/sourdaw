import { useId, useState } from 'react';

import { type GrandBouleVisualization } from '../components/GrandBouleVisualizations';

import { type EditorSection } from './grandBoulePanelModel';

export function useGrandBoulePanelEditor() {
    const [editorSection, setEditorSection] = useState<EditorSection>('piano');
    const editorSectionId = useId();
    const panelId = useId();
    const visualizationId = useId();
    const [openVisualizations, setOpenVisualizations] = useState<GrandBouleVisualization[]>([]);
    const [pianoPreviewHeld, setPianoPreviewHeld] = useState(false);

    const toggleVisualization = (visualization: GrandBouleVisualization): void => {
        setOpenVisualizations((current) => {
            if (current.includes(visualization)) {
                return current.filter((open) => open !== visualization);
            }
            return [...current, visualization];
        });
    };

    return {
        editorSection,
        setEditorSection,
        editorSectionId,
        panelId,
        visualizationId,
        openVisualizations,
        toggleVisualization,
        pianoPreviewHeld,
        setPianoPreviewHeld,
    };
}
