import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';

import { ExportMessage } from './ExportDialogMessage';

export const BROWSER_EXPORT_UNAVAILABLE_ID = 'export-browser-unavailable';
const BROWSER_EXPORT_UNAVAILABLE_DESCRIPTION =
    'Audio export needs a browser with the Save File picker and writable file storage. Open Sourdaw in Chrome with file saving enabled. Export Project File still works in this browser.';

export const BrowserExportUnavailableNotice = ({ unavailable }: { unavailable: boolean }): ReactElement => (
    <Stack
        id={BROWSER_EXPORT_UNAVAILABLE_ID}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        shrink={false}
        className={unavailable ? 'animate-in px-6 pb-4 duration-300 fade-in' : 'sr-only'}
    >
        {unavailable ? (
            <ExportMessage tone="warning">
                <p className="text-foreground">Audio export unavailable in this browser</p>
                <p>{BROWSER_EXPORT_UNAVAILABLE_DESCRIPTION}</p>
            </ExportMessage>
        ) : null}
    </Stack>
);
