/** The loop fields one side of an edit holds. An absent key is untouched by it; `null` is a field the clip lacks. */
export type ClipLoopFieldsSnapshot = {
    loopLength?: number | null;
    loopOriginBeat?: number | null;
};

/** The payload of a trim of the end, including optional recorded loop-field restoration. */
export type ClipEndTrimActionPayload = {
    clipId: string;
    newEndBeat: number;
    expectedEndBeat?: number;
    /**
     * The loop fields a recorded inverse or redo writes: `to`, and only while the clip still
     * holds `from`, so a later edit of them survives the replay. Only a trim that writes a
     * loop field records it, so a replay without it leaves them.
     */
    loopChange?: { from: ClipLoopFieldsSnapshot; to: ClipLoopFieldsSnapshot };
};
