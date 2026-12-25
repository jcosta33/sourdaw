import { type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { PROJECT_LINKS } from '../../models/projectLinks';

import { LastActionReadout, UndoHistoryButton } from './StatusBarReadouts';

const LINKS = [
    { href: PROJECT_LINKS.source, label: 'Source' },
    { href: PROJECT_LINKS.discussions, label: 'Discussions' },
    { href: PROJECT_LINKS.bugReport, label: 'Report a bug' },
];

/** Undo history and the project's own links, under the Audio status card's metrics. */
export const AudioStatusFoot = ({ onOpenLicenses }: { onOpenLicenses: () => void }): ReactElement => (
    // The negative margin takes the rule to both edges of the card.
    <div className="-mx-2 mt-2 border-t border-border-soft px-2 pt-2">
        <Row gap={2} className="min-w-0">
            <UndoHistoryButton />
            <LastActionReadout className="min-w-0 truncate text-[11px] text-text-tertiary" />
        </Row>
        <Row gap={1} wrap>
            <Button variant="ghost" size="default" onClick={onOpenLicenses} title="Third-party licenses and source">
                Third-party licenses
            </Button>
            {LINKS.map((link) => (
                <Button key={link.label} asChild variant="ghost" size="default">
                    <a href={link.href} target="_blank" rel="noopener noreferrer">
                        {link.label}
                    </a>
                </Button>
            ))}
        </Row>
    </div>
);
