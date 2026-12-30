import { type ReactElement } from 'react';

import { tokenSource } from '#/styles/tokenSource';

type DesignToken = { name: string; darkValue: string | undefined; lightValue: string | undefined };

function readDesignTokenBlock(block: string): [string, string][] {
    return Array.from(block.matchAll(/^\s*(--[\w-]+)\s*:\s*([^;]+);/gm), (match) => {
        const name = match[1];
        const value = match[2];
        if (name === undefined || value === undefined) {
            throw new Error('Expected a complete design token declaration');
        }
        return [name, value.trim()];
    });
}

function readDesignTokens(source: string): DesignToken[] {
    const uncommented = source.replaceAll(/\/\*[\s\S]*?\*\//gu, '');
    const darkBlocks = Array.from(uncommented.matchAll(/^@theme\s*\{([^}]*)\}/gmu), (match) => match[1] ?? '');
    const lightBlock = /^:root\.light\s*\{([^}]*)\}/mu.exec(uncommented)?.[1] ?? '';
    const tokens = new Map<string, DesignToken>();
    for (const darkBlock of darkBlocks) {
        for (const [name, darkValue] of readDesignTokenBlock(darkBlock)) {
            tokens.set(name, { name, darkValue, lightValue: undefined });
        }
    }
    for (const [name, lightValue] of readDesignTokenBlock(lightBlock)) {
        tokens.set(name, { name, darkValue: tokens.get(name)?.darkValue, lightValue });
    }
    return Array.from(tokens.values());
}

const DEFAULT_DESIGN_TOKENS = readDesignTokens(tokenSource);

export function DesignTokenGallery({ tokenCss = tokenSource }: { tokenCss?: string }): ReactElement {
    const tokens = tokenCss === tokenSource ? DEFAULT_DESIGN_TOKENS : readDesignTokens(tokenCss);
    return (
        <section aria-labelledby="design-tokens-heading" className="rounded-md border border-border bg-bg-panel p-4">
            <h2 id="design-tokens-heading" className="mb-3 text-sm">
                Design tokens ({tokens.length})
            </h2>
            <p className="mb-3 text-xs text-text-secondary">
                Names and values are parsed from <code>src/styles/tokens.css</code>.
            </p>
            <ul aria-label="Design tokens" className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
                {tokens.map(({ name, darkValue, lightValue }) => (
                    <li
                        key={name}
                        data-token-name={name}
                        className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2 rounded border border-border/50 px-2 py-1 text-xs"
                    >
                        <code className="truncate text-text-primary">{name}</code>
                        <div className="flex min-w-0 flex-col gap-1 text-text-secondary">
                            <span className="truncate" title={darkValue}>
                                Dark <code data-theme-value="dark">{darkValue ?? '—'}</code>
                            </span>
                            {lightValue !== undefined ? (
                                <span className="truncate" title={lightValue}>
                                    Light <code data-theme-value="light">{lightValue}</code>
                                </span>
                            ) : null}
                        </div>
                    </li>
                ))}
            </ul>
        </section>
    );
}
