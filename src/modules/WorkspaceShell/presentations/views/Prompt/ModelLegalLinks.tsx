import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';

export const ModelLegalLinks = (): ReactElement => (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Button
            variant="link"
            size="xs"
            type="button"
            className="h-auto justify-start px-1"
            onClick={() => window.open('/legal/THIRD-PARTY-NOTICES.md', '_blank')}
        >
            Legal notices
        </Button>
        <Button
            variant="link"
            size="xs"
            type="button"
            className="h-auto justify-start px-1"
            onClick={() => window.open('/legal/Llama-3.1-LICENSE.txt', '_blank')}
        >
            Llama 3.1 license
        </Button>
        <Button
            variant="link"
            size="xs"
            type="button"
            className="h-auto justify-start px-1"
            onClick={() => window.open('/legal/Llama-3.1-ACCEPTABLE-USE-POLICY.txt', '_blank')}
        >
            Acceptable Use Policy
        </Button>
    </div>
);
