export type PreparedHandle = {
    name: string;
    hasChanges: boolean;
    apply: () => boolean;
    revert: () => boolean;
    recoverAfterFailedApply: () => unknown[];
};
