export type ProjectBackupStorageLocation = 'browser' | 'folder';

export type ProjectBackupMetadata = {
    backupId: string;
    projectId: string;
    projectName: string;
    createdAt: number;
    projectRevision: string;
    byteLength: number;
    sha256: string;
    audioBufferIds: readonly string[];
    audioOwnershipToken: string;
    storageLocation: ProjectBackupStorageLocation;
    folderFileName?: string;
};

export type ProjectBackupRecord = ProjectBackupMetadata & {
    rootBytes: Uint8Array;
};

export type WriteProjectFolderBackupInput = {
    projectId: string;
    backupId: string;
    createdAt: number;
    encodeSdaw: () => Uint8Array;
};

export type WriteProjectFolderBackupResult =
    | { written: false }
    | { written: true; fileName: string };

export type DeleteProjectFolderBackupInput = {
    projectId: string;
    fileName: string;
};
