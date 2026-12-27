import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';

export const BROWSER_EXPORT_UNAVAILABLE_ID = 'export-browser-unavailable';
const BROWSER_EXPORT_UNAVAILABLE_DESCRIPTION =
    'Audio export needs a browser with the Save File picker and writable file storage. Open Sourdaw in Chrome with file saving enabled. Export Project File still works in this browser.';

export const BrowserExportUnavailableNotice = ({ unavailable }: { unavailable: boolean }): ReactElement => (
    <Stack
        id={BROWSER_EXPORT_UNAVAILABLE_ID}
        gap={1}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        shrink={false}
        className={unavailable ? 'animate-in fade-in duration-300' : 'sr-only'}
    >
        {unavailable ? (
            <>
                <span className="text-xs font-medium text-accent-amber">Audio export unavailable in this browser</span>
                <Row className="rounded-lg border border-edge-sheet bg-accent-amber/10 px-3 text-xs text-accent-amber">
                    {BROWSER_EXPORT_UNAVAILABLE_DESCRIPTION}
                </Row>
            </>
        ) : null}
    </Stack>
);
