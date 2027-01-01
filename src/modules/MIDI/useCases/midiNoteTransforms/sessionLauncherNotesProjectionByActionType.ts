type SessionLauncherNotesProjection = () => void;

function noNotesProjection(): void {
    return undefined;
}

export const sessionLauncherNotesProjectionByActionType: {
    readonly editLoopStationSlot: SessionLauncherNotesProjection;
    readonly toggleLoopRecord: SessionLauncherNotesProjection;
    readonly triggerScene: SessionLauncherNotesProjection;
} = {
    editLoopStationSlot: noNotesProjection,
    toggleLoopRecord: noNotesProjection,
    triggerScene: noNotesProjection,
};
