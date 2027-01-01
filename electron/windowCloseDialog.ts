export type NativeDialogWindow = { readonly isDestroyed: () => boolean };

export type NativeCloseDialog<Window extends NativeDialogWindow> = {
    readonly showMessageBox: (
        window: Window,
        options: {
            readonly type: 'warning';
            readonly buttons: string[];
            readonly defaultId: number;
            readonly cancelId: number;
            readonly message: string;
            readonly detail: string;
        }
    ) => Promise<{ readonly response: number }>;
};

export type NativeCloseDecision = 'save' | 'discard' | 'cancel';

/** Native loss-warning policy, kept separate from the close state machine. */
export const askToSaveBeforeClose = async <Window extends NativeDialogWindow>({
    window,
    dialog,
    title,
    recording,
}: {
    readonly window: Window | undefined;
    readonly dialog: NativeCloseDialog<Window>;
    readonly title: string;
    readonly recording?: boolean;
}): Promise<NativeCloseDecision> => {
    if (window === undefined || window.isDestroyed()) {
        return 'cancel';
    }
    const message =
        recording === true
            ? `A recording is in progress in “${title}”. Do you want to stop and save it before closing?`
            : `Do you want to save the changes you made to “${title}”?`;
    const detail =
        recording === true
            ? 'If you do not save, the recording in progress and any unsaved changes will be lost.'
            : 'Your changes will be lost if you do not save them.';
    const answer = await dialog.showMessageBox(window, {
        type: 'warning',
        buttons: ['Save', 'Don’t Save', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
        message,
        detail,
    });
    if (answer.response === 0) {
        return 'save';
    }
    if (answer.response === 1) {
        return 'discard';
    }
    return 'cancel';
};
