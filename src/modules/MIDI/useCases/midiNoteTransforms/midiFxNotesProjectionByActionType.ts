type MidiFxNotesProjection = () => void;

export function noNotesProjection(): void {
    return undefined;
}

export const midiFxNotesProjectionByActionType: {
    readonly addMidiFx: MidiFxNotesProjection;
    readonly removeMidiFx: MidiFxNotesProjection;
    readonly bypassMidiFx: MidiFxNotesProjection;
    readonly updateMidiFxParam: MidiFxNotesProjection;
} = {
    addMidiFx: noNotesProjection,
    removeMidiFx: noNotesProjection,
    bypassMidiFx: noNotesProjection,
    updateMidiFxParam: noNotesProjection,
};
