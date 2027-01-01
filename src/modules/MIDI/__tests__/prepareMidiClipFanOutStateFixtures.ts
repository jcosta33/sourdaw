export const EMPTY_STATE = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };

export function note(id: string, startBeat: number, pitch: number, probability?: number) {
    const row = { id, pitch, startBeat, duration: 1, velocity: 100 };
    if (probability === undefined) {
        return row;
    }
    return { ...row, probability };
}
