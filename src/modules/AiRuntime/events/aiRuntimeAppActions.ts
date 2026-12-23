export type AutoOrganizeTrackStateSnapshot = {
    trackId: string;
    name: string;
    color: string;
    parentId: string | null;
};

export type AutoOrganizeFolderGuardSnapshot = {
    folderId: string;
    name: string;
    color: string;
    parentId: string | null;
    childIds: string[];
    trackJson: string;
};

export type AutoOrganizeFolderRestoreSnapshot = {
    folderId: string;
    index: number;
    trackJson: string;
};

export type AiRuntimeAppAction =
    | {
          type: 'autoOrganizeProject';
          payload: {
              tracks: Array<{
                  trackId: string;
                  newName?: string;
                  color?: string;
                  folderName?: string;
              }>;
              expectedTracks?: AutoOrganizeTrackStateSnapshot[];
              replacementTracks?: AutoOrganizeTrackStateSnapshot[];
              expectedFolders?: AutoOrganizeFolderGuardSnapshot[];
              removeFolderIds?: string[];
              restoreFolders?: AutoOrganizeFolderRestoreSnapshot[];
              expectedTrackOrder?: string[];
              replacementTrackOrder?: string[];
          };
      }
    | { type: 'getMentorTips'; payload?: undefined };

declare module '#/utils/handlerContract' {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration-merging target: a type alias cannot merge
    interface AppActionRegistry {
        aiRuntime: AiRuntimeAppAction;
    }
}
