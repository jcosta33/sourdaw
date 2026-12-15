/**
 * Pure data shape for progress callbacks shared by the download use case and
 * repository download manager. Kept in models/ so the repository can consume it
 * without crossing the repositories-no-business boundary.
 */
export type ModelDownloadProgressPayload = {
    modelId: string;
    bytesDownloaded: number;
    totalBytes: number;
    /** 0–1 */
    progress: number;
    stage: 'downloading' | 'verifying' | 'extracting' | 'storing' | 'complete' | 'error';
    error?: string;
};
