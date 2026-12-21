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
        // `cancel`, and the window focus that follows a closed dialog, do not
        // prove the pick failed: a browser can emit `cancel` before the `change`
        // of an accepted selection (observed in headless Firefox), and `change`
        // can also land after focus returns. Settle the pick as dismissed only
        // when the user next acts on the page without a change having selected
        // files. `cancel` is not emitted by every environment (older Electron /
        // Chromium builds never emit it), so focus remains a dismissal signal.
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
            window.removeEventListener('focus', onDismissalSignal);
            window.removeEventListener('pointerdown', onInteraction);
            window.removeEventListener('keydown', onInteraction);
        }

        function settle(value: File[] | null): void {
            if (settled) {
                return;
            }
            settled = true;
            disposeListeners();
            resolve(value);
        }

        function onDismissalSignal(): void {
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

        input.addEventListener('cancel', onDismissalSignal);
        window.addEventListener('focus', onDismissalSignal);
        window.addEventListener('pointerdown', onInteraction);
        window.addEventListener('keydown', onInteraction);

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
