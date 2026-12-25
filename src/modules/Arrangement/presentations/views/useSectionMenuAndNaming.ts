import { useState } from 'react';

import { type ArrangementSection } from '../../models/Marker';

import { type SectionBarMenuState } from './SectionBarMenu';

/** Which menu the arrangement bar shows, and which section is being named. */
export const useSectionMenuAndNaming = (sections: readonly ArrangementSection[]) => {
    const [menu, setMenu] = useState<SectionBarMenuState | null>(null);
    /** The section being named, and whether a key asked, which is when the focus returns to it. */
    const [editing, setEditing] = useState<{ sectionId: string; fromKeyboard: boolean } | null>(null);
    const editingId = editing?.sectionId ?? null;

    const hasSection = (sectionId: string): boolean => sections.some((section) => section.id === sectionId);

    // A section that has gone takes its menu and its name field with it, so an undo reopens neither.
    if (menu?.kind === 'section' && !hasSection(menu.sectionId)) {
        setMenu(null);
    }
    if (editingId !== null && !hasSection(editingId)) {
        setEditing(null);
    }

    return { menu, setMenu, editing, editingId, setEditing };
};
