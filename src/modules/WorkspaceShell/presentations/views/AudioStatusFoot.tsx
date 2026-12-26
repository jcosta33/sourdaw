import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { PROJECT_LINKS } from '../../models/projectLinks';

const LINKS = [
    { href: PROJECT_LINKS.source, label: 'Source' },
    { href: PROJECT_LINKS.discussions, label: 'Discussions' },
    { href: PROJECT_LINKS.bugReport, label: 'Report a bug' },
];

/** The project's own links, under the Audio status card's metrics. */
export const AudioStatusFoot = ({ onOpenLicenses }: { onOpenLicenses: () => void }): ReactElement => (
    // The negative margin takes the rule to both edges of the card.
    <div className="-mx-2 mt-2 border-t border-border-soft px-2 pt-2">
        {/* Each key pads its words by the card's own inset, and reaches out by as much, so that the words
            line up with the labels above and the key's faces stay inside the card. */}
        <Stack gap={0.5} className="-mx-2">
            <Button
                variant="row"
                size="sm"
                className="h-7"
                onClick={onOpenLicenses}
                title="Third-party licenses and source"
            >
                Third-party licenses
            </Button>
            {LINKS.map((link) => (
                <Button key={link.label} asChild variant="row" size="sm" className="h-7">
                    <a href={link.href} target="_blank" rel="noopener noreferrer">
                        {link.label}
                    </a>
                </Button>
            ))}
        </Stack>
    </div>
);
