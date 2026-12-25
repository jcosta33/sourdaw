import { type ReactElement, type ReactNode } from 'react';

export function GallerySection({ title, children }: { title: string; children: ReactNode }): ReactElement {
    const headingId = `control-gallery-${title.toLowerCase().replaceAll(' ', '-')}`;
    return (
        <section aria-labelledby={headingId} className="rounded-md border border-border bg-bg-panel p-4">
            <h2 id={headingId} className="mb-4 text-sm font-semibold text-text-primary">
                {title}
            </h2>
            <div className="flex flex-wrap items-center gap-5">{children}</div>
        </section>
    );
}
