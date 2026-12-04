import { type ActionHandler, type AppAction } from '#/utils/handlerContract';

import { handleAddNotes } from '../handlers/noteCrud/handleAddNotes';
import { handleEditMidiNotes } from '../handlers/noteCrud/handleEditMidiNotes';
import { handleReplaceOriginalMidiBaseRow } from '../handlers/noteCrud/handleReplaceOriginalMidiBaseRow';
import { handleCopyMidiArticulations } from '../handlers/noteTransform/handleCopyMidiArticulations';
import { handleHumanizeNotes } from '../handlers/noteTransform/handleHumanizeNotes';
import { handleInvertNotes } from '../handlers/noteTransform/handleInvertNotes';
import { handleQuantizeNoteLengths } from '../handlers/noteTransform/handleQuantizeNoteLengths';
import { handleQuantizeNotes } from '../handlers/noteTransform/handleQuantizeNotes';
import { handleRemoveShortMidiOverlaps } from '../handlers/noteTransform/handleRemoveShortMidiOverlaps';
import { handleRestoreMidiClipNotes } from '../handlers/noteTransform/handleRestoreMidiClipNotes';
import { handleRetrogradeNotes } from '../handlers/noteTransform/handleRetrogradeNotes';
import { handleScaleAllVelocities } from '../handlers/noteTransform/handleScaleAllVelocities';
import { handleScaleVelocities } from '../handlers/noteTransform/handleScaleVelocities';
import { handleSetAllVelocities } from '../handlers/noteTransform/handleSetAllVelocities';
import { handleTransposeNotes } from '../handlers/noteTransform/handleTransposeNotes';

import { type ChordTrackHandlersMap, getChordTrackHandlers } from './getChordTrackHandlers';

type MidiNoteTransformAppAction =
    | Extract<AppAction, { type: 'addNotes' }>
    | Extract<AppAction, { type: 'copyMidiArticulations' }>
    | Extract<AppAction, { type: 'editMidiNotes' }>
    | Extract<AppAction, { type: 'humanizeNotes' }>
    | Extract<AppAction, { type: 'invertNotes' }>
    | Extract<AppAction, { type: 'quantizeNoteLengths' }>
    | Extract<AppAction, { type: 'quantizeNotes' }>
    | Extract<AppAction, { type: 'replaceOriginalMidiBaseRow' }>
    | Extract<AppAction, { type: 'removeShortMidiOverlaps' }>
    | Extract<AppAction, { type: 'restoreMidiClipNotes' }>
    | Extract<AppAction, { type: 'retrogradeNotes' }>
    | Extract<AppAction, { type: 'scaleAllVelocities' }>
    | Extract<AppAction, { type: 'scaleVelocities' }>
    | Extract<AppAction, { type: 'setAllVelocities' }>
    | Extract<AppAction, { type: 'transposeNotes' }>;

type MidiNoteTransformOwnHandlersMap = {
    [Action in MidiNoteTransformAppAction as Action['type']]: ActionHandler<Action>;
};

export type MidiNoteTransformHandlersMap = MidiNoteTransformOwnHandlersMap & ChordTrackHandlersMap;

/**
 * Merges MIDI note-transform and chord-track `ActionHandler` maps for Command. The chord track rides this
 * map because every executable command registers through one of the maps the registry census names. Does **not** call `createHandler` here.
 */
export function getMidiNoteTransformHandlers(): MidiNoteTransformHandlersMap {
    return {
        addNotes: handleAddNotes,
        editMidiNotes: handleEditMidiNotes,
        copyMidiArticulations: handleCopyMidiArticulations,
        humanizeNotes: handleHumanizeNotes,
        invertNotes: handleInvertNotes,
        quantizeNoteLengths: handleQuantizeNoteLengths,
        quantizeNotes: handleQuantizeNotes,
        replaceOriginalMidiBaseRow: handleReplaceOriginalMidiBaseRow,
        removeShortMidiOverlaps: handleRemoveShortMidiOverlaps,
        restoreMidiClipNotes: handleRestoreMidiClipNotes,
        retrogradeNotes: handleRetrogradeNotes,
        scaleAllVelocities: handleScaleAllVelocities,
        scaleVelocities: handleScaleVelocities,
        setAllVelocities: handleSetAllVelocities,
        transposeNotes: handleTransposeNotes,
        ...getChordTrackHandlers(),
    };
}
