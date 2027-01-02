import { createEventBus } from '#/infra/events/createEventBus';
import { type VoidPayload } from '#/infra/events/types';
import { logger } from '#/infra/logger/appLogger';
import { type TrackRemovedPayload, type TrackSelectionChangedPayload } from '#/modules/Arrangement/events';
import { type AudioDeviceLoadedPayload, type AudioDeviceRemovedPayload } from '#/modules/AudioEngine/events';
import { type ToggleVoiceCommandPayload } from '#/modules/Command/events';
import { type CrumbsModeChangedPayload } from '#/modules/Crumbs/events';
import {
    type MidiOutPayload,
    type MidiNoteOnPayload,
    type MidiNoteOffPayload,
    type MidiPedalCcPayload,
} from '#/modules/MIDI/events';
import {
    type ShowDevicePanelGenericPayload,
    type NotifyPayload,
    type ConfirmPayload,
    type PromptPayload,
    type ZoomToSelectionPayload,
    type OpenPreferencesPayload,
} from '#/modules/WorkspaceShell/events';
import { type YeastNotesOffPayload } from '#/modules/Yeast/events';

export type AppEvents = {
    // Domain events
    'track.removed': TrackRemovedPayload;
    'track.selectionChanged': TrackSelectionChangedPayload;
    'audioDevice.loaded': AudioDeviceLoadedPayload;
    'audioDevice.removed': AudioDeviceRemovedPayload;
    'crumbs.modeChanged': CrumbsModeChangedPayload;

    // Panel toggles
    'panel.showDevice': ShowDevicePanelGenericPayload;
    'bottomDock.showEditor': VoidPayload;
    'bottomDock.showAgent': VoidPayload;

    // Dialog triggers
    'dialog.openAllProjects': VoidPayload;
    'dialog.openDiagnosticReport': VoidPayload;
    'dialog.openExport': VoidPayload;
    'dialog.openPreferences': OpenPreferencesPayload;

    // MIDI
    'midi.out': MidiOutPayload;
    'midi.noteOn': MidiNoteOnPayload;
    'midi.noteOff': MidiNoteOffPayload;
    'midi.pedalCc': MidiPedalCcPayload;
    // Note Offs a Yeast rack mutation (mid-playback processor removal) left
    // hanging; the AudioEngine routes them to the live instrument.
    'yeast.notesOff': YeastNotesOffPayload;

    // Timeline / zoom
    'zoom.toFit': VoidPayload;
    'zoom.toSelection': ZoomToSelectionPayload;
    'zoom.scrollToPlayhead': VoidPayload;

    // Voice command
    'voice.toggle': ToggleVoiceCommandPayload;

    // Notifications
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

export const eventBus = createEventBus<AppEvents>();

export { logger };
