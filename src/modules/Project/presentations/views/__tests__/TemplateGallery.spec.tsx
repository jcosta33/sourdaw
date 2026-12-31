import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TemplateGallery } from '../TemplateGallery';

const TEMPLATES = [
    { id: 'empty', name: 'Empty Project', description: 'A blank canvas.', category: 'empty' },
    { id: 'pop-song', name: 'Pop Song', description: 'A band', category: 'music' },
    { id: 'podcast', name: 'Podcast Booth', description: 'A talk show', category: 'podcast' },
    {
        id: 'demo-nebula-drift',
        name: 'Nebula Drift',
        description: 'A long description of the demo.',
        category: 'demo',
    },
] as const;

const card = (name: string) => screen.getByRole('button', { name });
const cards = () => within(screen.getByRole('tabpanel')).getAllByRole('button');

describe('TemplateGallery', () => {
    it('shows every template under All and marks All as the selected tab', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        expect(screen.getByRole('tablist', { name: 'Template category' })).toBeInTheDocument();
        expect(screen.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
        expect(cards()).toHaveLength(4);
    });

    it('heads the templates and the demos apart under All', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        const headings = screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);
        expect(headings).toEqual(['Templates', 'Demos']);
        expect(screen.queryByText('Pre-baked recipes')).not.toBeInTheDocument();
        expect(screen.queryByText("Hear what's cooking")).not.toBeInTheDocument();
    });

    it.each(['dialog', 'launch'] as const)(
        'names the templates for a screen reader only and writes the Demos heading, in the %s layout',
        (layout) => {
            render(<TemplateGallery layout={layout} templates={TEMPLATES} onSelect={vi.fn()} />);

            expect(screen.getByRole('heading', { level: 3, name: 'Templates' })).toHaveClass('sr-only');
            expect(screen.getByRole('heading', { level: 3, name: 'Demos' })).not.toHaveClass('sr-only');
        }
    );

    it.each([
        ['Demos', 'Demos'],
        ['Music', 'Templates'],
        ['Podcast', 'Templates'],
    ])('keeps only the %s cards under the %s heading', (tab, heading) => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        fireEvent.click(screen.getByRole('tab', { name: tab }));

        expect(screen.getAllByRole('heading', { level: 3 }).map((found) => found.textContent)).toEqual([heading]);
        expect(cards()).toHaveLength(1);
    });

    it('narrows the cards and moves the selected tab when a category is chosen', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        fireEvent.click(screen.getByRole('tab', { name: 'Podcast' }));

        expect(screen.getByRole('tab', { name: 'Podcast' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'false');
        expect(card('Podcast Booth')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Pop Song' })).not.toBeInTheDocument();
    });

    it('ties the card area to the selected tab', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        fireEvent.click(screen.getByRole('tab', { name: 'Music' }));

        const panel = screen.getByRole('tabpanel', { name: 'Music' });
        expect(panel).toContainElement(card('Pop Song'));
        expect(screen.getByRole('tab', { name: 'Music' })).toHaveAttribute('aria-controls', panel.id);
    });

    it('opens on the requested initial category', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} initialCategory="demo" />);

        expect(screen.getByRole('tab', { name: 'Demos' })).toHaveAttribute('aria-selected', 'true');
        expect(card('Nebula Drift')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Pop Song' })).not.toBeInTheDocument();
    });

    it('reports the id of the selected template', () => {
        const onSelect = vi.fn();
        render(<TemplateGallery templates={TEMPLATES} onSelect={onSelect} />);

        fireEvent.click(card('Pop Song'));

        expect(onSelect).toHaveBeenCalledExactlyOnceWith('pop-song');
    });

    it('reports the id of a card that is not the first one', () => {
        const onSelect = vi.fn();
        render(<TemplateGallery templates={TEMPLATES} onSelect={onSelect} />);

        fireEvent.click(card('Nebula Drift'));

        expect(onSelect).toHaveBeenCalledExactlyOnceWith('demo-nebula-drift');
    });

    it('reports the id of a card chosen after narrowing to a category', () => {
        const onSelect = vi.fn();
        render(<TemplateGallery templates={TEMPLATES} onSelect={onSelect} />);

        fireEvent.click(screen.getByRole('tab', { name: 'Podcast' }));
        fireEvent.click(card('Podcast Booth'));

        expect(onSelect).toHaveBeenCalledExactlyOnceWith('podcast');
    });

    it.each(['Demos', 'Music', 'Podcast', 'Film', 'All'])(
        'labels the selected %s tab in the choice colour so it clears 4.5:1',
        (name) => {
            render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

            fireEvent.click(screen.getByRole('tab', { name }));

            const tab = screen.getByRole('tab', { name });
            expect(tab).toHaveClass('text-choice');
            expect(tab.className).not.toContain('text-[var(--color-accent');
        }
    );

    it('pads the scroll area on every side so a focus outline is not clipped', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        expect(screen.getByRole('tabpanel')).toHaveClass('p-2');
    });

    it('keeps the card area from scrolling sideways', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        expect(screen.getByRole('tabpanel')).toHaveClass('overflow-x-hidden', 'overflow-y-auto');
    });

    it('reserves the same scrollbar gutter for the tabs row as for the card area', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} heading={<h2>New project</h2>} />);

        const tabsRow = screen.getByRole('heading', { name: 'New project' }).parentElement;
        expect(tabsRow).toHaveClass('[scrollbar-gutter:stable]');
        expect(screen.getByRole('tabpanel')).toHaveClass('[scrollbar-gutter:stable]');
    });

    it('leaves the scrolling to whatever holds it on the launch shelf, so the tabs move with the cards', () => {
        render(<TemplateGallery layout="launch" templates={TEMPLATES} onSelect={vi.fn()} />);

        const panel = screen.getByRole('tabpanel');
        expect(panel).toHaveClass('p-2');
        expect(panel).not.toHaveClass('overflow-y-auto');
        expect(panel).not.toHaveClass('flex-1');
    });

    it('renders cards as native buttons that can wrap their short text', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        const demo = card('Nebula Drift');
        expect(demo.tagName).toBe('BUTTON');
        expect(demo).toHaveAttribute('type', 'button');
        expect(demo).toHaveClass('min-w-0');
        expect(demo).not.toHaveClass('whitespace-nowrap');
        expect(screen.getByText(/Drones, plucks/)).toHaveClass('line-clamp-2', 'max-w-[260px]');
    });

    // The text box has one height at each card width, so that no card's height follows the length of its text.
    it('gives a narrow card a third summary line out of its picture', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        const demo = card('Nebula Drift');
        expect(demo).toHaveClass('@container');
        expect(screen.getByText(/Drones, plucks/)).toHaveClass(
            'h-[30px]',
            '@max-[180px]:h-[45px]',
            '@max-[180px]:line-clamp-3'
        );
        expect(demo.firstElementChild).toHaveClass('@max-[180px]:[--summary-third-line:15px]');
    });

    it.each(['Pop Song', 'Nebula Drift'])(
        'writes the %s card name in the resting tone, and in full when pointed at or focused',
        (title) => {
            render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

            const name = within(card(title)).getByText(title);
            expect(card(title)).toHaveClass('group');
            expect(name).toHaveClass(
                'text-name-idle',
                'group-enabled:group-hover:text-foreground',
                'group-focus-visible:text-foreground'
            );
            expect(name).not.toHaveClass('text-foreground');
            expect(name).not.toHaveClass('text-text-primary');
        }
    );

    it('names a card by its template and describes it with the long description', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        expect(card('Nebula Drift')).toHaveAccessibleDescription('A long description of the demo.');
        expect(card('Nebula Drift')).toHaveAttribute('title', 'A long description of the demo.');
        expect(card('Nebula Drift')).not.toHaveTextContent('A long description of the demo.');
    });

    it.each([
        ['Empty Project', 'Blank'],
        ['Pop Song', 'Music'],
        ['Podcast Booth', 'Podcast'],
    ])('says the category of the %s card as %s, and does not show it', (name, word) => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        const description = TEMPLATES.find((template) => template.name === name)?.description;
        expect(card(name)).toHaveAccessibleDescription(`${word}. ${description}`);
        expect(within(card(name)).queryByText(word)).not.toBeInTheDocument();
        expect(within(card(name)).getByText(`${word}. ${description}`)).toHaveClass('sr-only');
    });

    it.each([
        ['Nebula Drift', '0 0 254 176'],
        ['Pop Song', '0 0 200 152'],
    ])('draws the picture of the %s card on a %s sheet', (name, viewBox) => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        expect(card(name).querySelector('svg')).toHaveAttribute('viewBox', viewBox);
    });

    it('writes no category on a demo card', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        expect(card('Nebula Drift')).not.toHaveTextContent('Demo');
    });

    it('shows the long description on a card that has no picture', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        expect(within(card('Empty Project')).getByText('A blank canvas.')).not.toHaveClass('sr-only');
    });

    it('disables every card while disabled', () => {
        const onSelect = vi.fn();
        render(<TemplateGallery templates={TEMPLATES} onSelect={onSelect} disabled />);

        const found = cards();
        expect(found).toHaveLength(4);
        for (const button of found) {
            expect(button).toBeDisabled();
        }
        fireEvent.click(card('Pop Song'));
        expect(onSelect).not.toHaveBeenCalled();
    });

    it('stands up to five templates and four demos across on the launch shelf, and four in the dialog', () => {
        const { rerender } = render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} layout="launch" />);
        const gridOf = (name: string) => card(name).parentElement;

        expect(gridOf('Pop Song')).toHaveClass('min-[960px]:grid-cols-4', 'min-[1180px]:grid-cols-5');
        expect(gridOf('Nebula Drift')).toHaveClass('min-[960px]:grid-cols-4');
        expect(gridOf('Nebula Drift')).not.toHaveClass('min-[1180px]:grid-cols-5');

        rerender(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} />);

        expect(gridOf('Pop Song')).toHaveClass('@min-[880px]:grid-cols-4');
        expect(gridOf('Nebula Drift')).toHaveClass('@min-[880px]:grid-cols-4');
    });

    it('places the heading it is given in the tabs row', () => {
        render(<TemplateGallery templates={TEMPLATES} onSelect={vi.fn()} heading={<h2>New project</h2>} />);

        const heading = screen.getByRole('heading', { level: 2, name: 'New project' });
        expect(heading.parentElement).toContainElement(screen.getByRole('tablist'));
    });
});
