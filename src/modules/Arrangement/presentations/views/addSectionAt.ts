import { executeUserAppAction } from '#/modules/Command/useCases';

const NEW_SECTION_BEATS = 16;
const NEW_SECTION_NAME = 'New Section';

/** Adds a section of the usual length and name, starting on the beat that holds `beat`. */
export const addSectionAt = (beat: number): void => {
    const startBeat = Math.floor(beat);
    // The section shows up through the store; nothing here waits on the command.
    void executeUserAppAction({
        type: 'addSection',
        payload: { startBeat, endBeat: startBeat + NEW_SECTION_BEATS, name: NEW_SECTION_NAME },
    });
};
