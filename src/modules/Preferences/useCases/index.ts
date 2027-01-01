// Public contract surface for cross-module preference operations.
// Re-exports only from files within this folder.

export { AUDIO_PROCESSING_PROFILE_GUIDANCE } from './audioProcessingProfileGuidance';
export { updatePreferences } from './updatePreferences';
export { resetPreferences } from './resetPreferences';
export { onSoloModePreferenceApplied } from './onSoloModePreferenceApplied';
export { setTrackHeight } from './setTrackHeight';
export { setTimelineMinimapHeight } from './setTimelineMinimapHeight';
export { gridSnapBeats } from './gridSnapBeats';
export { normalizeUiScale } from './normalizeUiScale';
export { defaultPreferences, TRACK_HEIGHT_VALUES } from './preferencesDefaults';
export { SHORTCUT_PREFERENCES_LABELS } from './shortcutPreferencesLabels';
