import { type AudioGraphScheduleMidiCommand } from '../../models/AudioGraphBackend';

/** Structural span of one scheduled playback for window-overlap tally checks. */
export type NativeScheduledPlaybackSpan = Readonly<{ rawIterEndSec: number }>;

export type NativeProgrammeHooks = Readonly<{
    onBufferScheduled: (buffer: AudioBuffer, playbacks: readonly NativeScheduledPlaybackSpan[]) => void;
    onMidiNotesScheduled: (commands: readonly AudioGraphScheduleMidiCommand[]) => void;
}>;

export type NativeProgrammeHooksInput = Partial<NativeProgrammeHooks>;

const NOOP_HOOKS: NativeProgrammeHooks = {
    onBufferScheduled: () => {},
    onMidiNotesScheduled: () => {},
};

/** Non-optional hook pair so budgeted render functions call hooks without `?.` branches. */
export function resolveNativeProgrammeHooks(hooks: NativeProgrammeHooksInput | undefined): NativeProgrammeHooks {
    if (hooks === undefined) {
        return NOOP_HOOKS;
    }
    return {
        onBufferScheduled: hooks.onBufferScheduled ?? NOOP_HOOKS.onBufferScheduled,
        onMidiNotesScheduled: hooks.onMidiNotesScheduled ?? NOOP_HOOKS.onMidiNotesScheduled,
    };
}
