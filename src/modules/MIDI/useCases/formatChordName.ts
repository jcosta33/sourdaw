import { projectStore } from '#/modules/Project/stores';
import { keyUsesFlats } from '#/utils/Music/MusicalScale';

import { formatChordName as formatChordNameModel, type ChordEvent } from '../models/ChordEvent';

export function formatChordName(event: ChordEvent, useFlats?: boolean): string {
    if (useFlats !== undefined) {
        return formatChordNameModel(event, useFlats);
    }

    const project = projectStore.value;
    const resolvedUseFlats = project ? keyUsesFlats(project.keyRoot, project.scaleName) : false;
    return formatChordNameModel(event, resolvedUseFlats);
}
