import { useId, useState } from 'react';

import { type EditorSection } from './grandBoulePanelModel';

export function useGrandBoulePanelEditor() {
    const [editorSection, setEditorSection] = useState<EditorSection>('piano');
    const editorSectionId = useId();
    const panelId = useId();
    const [pianoPreviewHeld, setPianoPreviewHeld] = useState(false);

    return {
        editorSection,
        setEditorSection,
        editorSectionId,
        panelId,
        pianoPreviewHeld,
        setPianoPreviewHeld,
    };
}
