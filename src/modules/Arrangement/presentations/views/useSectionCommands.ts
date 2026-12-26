import { useAnnouncement } from '#/components/daw/useAnnouncement';
import { createMusicalPositionProjector } from '#/modules/Transport/useCases';

import { type ArrangementSection } from '../../models/Marker';

import { describeMarkerPosition } from './markerFlagActions';
import { moveSectionTo, readSectionStart, removeSectionById } from './sectionActions';
import { useBeatMoves } from './useBeatMoves';

type SectionCommandsInput = {
    sections: readonly ArrangementSection[];
    focusSection: (section: ArrangementSection) => void;
    /** Names the section whose going moves focus to no neighbour; null names none. */
    setUnrecovered: (sectionId: string | null) => void;
};

/** A section moved by a beat or deleted, and what is read out once the project has done it. */
export const useSectionCommands = ({ sections, focusSection, setUnrecovered }: SectionCommandsInput) => {
    const { announcement, announce } = useAnnouncement();
    const moveToNextBeat = useBeatMoves({ read: readSectionStart, write: moveSectionTo });

    const moveByBeat = async (section: ArrangementSection, step: -1 | 1): Promise<void> => {
        const beat = await moveToNextBeat(section.id, step);
        if (beat === null) {
            return;
        }
        focusSection({ ...section, startBeat: beat, endBeat: beat + (section.endBeat - section.startBeat) });
        const position = describeMarkerPosition(beat, createMusicalPositionProjector());
        announce(`${section.name} moved to ${position}`);
    };

    const deleteSection = async (sectionId: string, fromKeyboard: boolean): Promise<void> => {
        const section = sections.find((candidate) => candidate.id === sectionId);
        if (!section) {
            return;
        }
        setUnrecovered(fromKeyboard ? null : sectionId);
        const isRemoved = await removeSectionById(sectionId);
        setUnrecovered(null);
        if (isRemoved) {
            announce(`${section.name} deleted`);
        }
    };

    return { announcement, moveByBeat, deleteSection };
};
