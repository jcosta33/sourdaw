export type DialogFilter = {
    name: string;
    extensions: string[];
};

export type OpenFileOptions = {
    filters?: DialogFilter[];
    multiple?: boolean;
};

/** Browser selections carry no native path grant, including cancellation after a rejected native opening. */
export type OpenFileSelection = string[] | { kind: 'browser-files'; files: File[] | null };

export function openViaBrowser(options: OpenFileOptions): Promise<File[] | null> {
    return new Promise((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = options.multiple ?? false;

        if (options.filters && options.filters.length > 0) {
            input.accept = options.filters.flatMap((freq) => freq.extensions.map((ext) => `.${ext}`)).join(',');
        }

        let settled = false;
        // A `cancel` only means the dialog was dismissed once that dialog has
        // actually taken the window's focus: Playwright's Firefox driver emits
        // `cancel` when it opens the chooser, before the selected files arrive
        // as `change`, and settling on that dropped the selection (#8512).
        // The window focus that follows a closed dialog, and the next user
        // action, are the fallback for environments that never emit `cancel`
        // (older Electron / Chromium builds).
        let windowLostFocus = false;
        let dismissalSignalled = false;

        function readInputFiles(): File[] {
            const files: File[] = [];
            if (input.files) {
                for (let index = 0; index < input.files.length; index++) {
                    files.push(input.files[index]!);
                }
            }
            return files;
        }

        function disposeListeners(): void {
            window.removeEventListener('blur', onBlur);
            window.removeEventListener('focus', onFocus);
            window.removeEventListener('pointerdown', onInteraction, true);
            window.removeEventListener('keydown', onInteraction, true);
        }

        function settle(value: File[] | null): void {
            if (settled) {
                return;
            }
            settled = true;
            disposeListeners();
            resolve(value);
        }

        function onBlur(): void {
            windowLostFocus = true;
        }

        function onFocus(): void {
            dismissalSignalled = true;
        }

        function onInteraction(): void {
            if (!dismissalSignalled) {
                return;
            }
            const files = readInputFiles();
            settle(files.length > 0 ? files : null);
        }

        input.addEventListener('change', () => {
            const files = readInputFiles();
            settle(files.length > 0 ? files : null);
        });

        input.addEventListener('cancel', () => {
            if (windowLostFocus) {
                settle(null);
            }
        });
        window.addEventListener('blur', onBlur);
        window.addEventListener('focus', onFocus);
        window.addEventListener('pointerdown', onInteraction, true);
        window.addEventListener('keydown', onInteraction, true);

        try {
            input.click();
        } catch (error) {
            if (!settled) {
                settled = true;
                disposeListeners();
                reject(error);
            }
        }
    });
}
