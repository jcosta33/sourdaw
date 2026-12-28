import { midiStore } from '../../stores/midiStore';

/** Whether the store holds a note list, controller list, and pitch-bend list for the clip, empty or not. */
export function readControllerListPresence(clipId: string): { notes: boolean; cc: boolean; pitchBend: boolean } {
    const midiState = midiStore.value;
    return {
        notes: Object.hasOwn(midiState?.notesByClipId ?? {}, clipId),
        cc: Object.hasOwn(midiState?.ccByClipId ?? {}, clipId),
        pitchBend: Object.hasOwn(midiState?.pitchBendByClipId ?? {}, clipId),
    };
}
