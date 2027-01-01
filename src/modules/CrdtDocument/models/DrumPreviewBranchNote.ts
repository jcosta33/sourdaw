const PREFIX = 'agent-preview:';

/** The branch note that marks a temporary drum preview branch. */
export const drumPreviewBranchNote = {
    forOwner: (ownerId: string): string => `${PREFIX}${ownerId}`,
    marksPreview: (note: string): boolean => note.startsWith(PREFIX),
};
