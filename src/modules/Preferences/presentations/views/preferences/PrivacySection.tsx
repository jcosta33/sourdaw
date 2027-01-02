import { type ReactElement } from 'react';

import ReactMarkdown from 'react-markdown';

import privacy from '../../../../../../PRIVACY.md?raw';

import { PreferencesPage } from '../PreferencesPage';

export const PrivacySection = (): ReactElement => (
    <PreferencesPage title="Privacy">
        <article className="space-y-3 text-sm leading-relaxed text-text-secondary [&_a]:text-text-primary [&_a]:underline [&_h3]:text-base [&_h3]:font-semibold [&_h3]:text-text-primary">
            <ReactMarkdown
                skipHtml
                disallowedElements={['h1', 'img']}
                components={{
                    h2: ({ children }) => <h3>{children}</h3>,
                    a: ({ href, children }) => (
                        <a href={href} target="_blank" rel="noopener noreferrer">
                            {children}
                        </a>
                    ),
                }}
            >
                {privacy}
            </ReactMarkdown>
        </article>
    </PreferencesPage>
);
