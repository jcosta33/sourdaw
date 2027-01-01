import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/Project/useCases', () => ({
    importSclFile: vi.fn(),
}));

import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { importSclFile } from '#/modules/Project/useCases';
import { contrastRatio, mix, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

import { ProjectTab } from '../ProjectTab';

const mockedUseStore = vi.mocked(useStore);
const mockedExecuteUserAppAction = vi.mocked(executeUserAppAction);
const mockedImportScl = vi.mocked(importSclFile);

function setProject(project: Record<string, unknown> | null): void {
    mockedUseStore.mockReturnValue(project);
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe('ProjectTab — empty state', () => {
    it('renders an empty div when project is null', () => {
        setProject(null);
        const { container } = render(<ProjectTab />);
        expect(container.firstChild).toBeEmptyDOMElement();
    });
});

describe('ProjectTab — project meta display', () => {
    it('displays the project name', () => {
        setProject({ name: 'My Song', createdAt: 0, keyRoot: 0, scaleName: 'major', tuning: { name: '12-TET' } });
        render(<ProjectTab />);
        expect(screen.getByText('My Song')).toBeInTheDocument();
    });

    it('displays the tuning name', () => {
        setProject({ name: 'X', createdAt: 0, keyRoot: 0, scaleName: 'major', tuning: { name: 'Equal Temperament' } });
        render(<ProjectTab />);
        expect(screen.getByText('Equal Temperament')).toBeInTheDocument();
    });

    it('displays the scale label rather than its identifier', () => {
        setProject({ name: 'X', createdAt: 0, keyRoot: 0, scaleName: 'harmonicMinor', tuning: { name: 'ET' } });
        render(<ProjectTab />);
        expect(screen.getByText('Harmonic Minor')).toBeInTheDocument();
        expect(screen.queryByText('harmonicMinor')).not.toBeInTheDocument();
    });

    it('shows a stored scale name outside the label table as itself', () => {
        setProject({ name: 'X', createdAt: 0, keyRoot: 0, scaleName: '__proto__', tuning: { name: 'ET' } });
        render(<ProjectTab />);
        expect(screen.getByText('__proto__')).toBeInTheDocument();
    });

    it('displays the key name from keyRoot (0 → C)', () => {
        setProject({ name: 'X', createdAt: 0, keyRoot: 0, scaleName: 'major', tuning: { name: 'ET' } });
        render(<ProjectTab />);
        expect(screen.getByText('C')).toBeInTheDocument();
    });

    it('displays the key name from keyRoot (5 → F)', () => {
        setProject({ name: 'X', createdAt: 0, keyRoot: 5, scaleName: 'major', tuning: { name: 'ET' } });
        render(<ProjectTab />);
        expect(screen.getByText('F')).toBeInTheDocument();
    });

    it('wraps keyRoot > 11 via modulo (12 → C)', () => {
        setProject({ name: 'X', createdAt: 0, keyRoot: 12, scaleName: 'major', tuning: { name: 'ET' } });
        render(<ProjectTab />);
        expect(screen.getByText('C')).toBeInTheDocument();
    });

    it('wraps keyRoot to correct name (11 → B)', () => {
        setProject({ name: 'X', createdAt: 0, keyRoot: 11, scaleName: 'major', tuning: { name: 'ET' } });
        render(<ProjectTab />);
        expect(screen.getByText('B')).toBeInTheDocument();
    });
});

describe('ProjectTab — Import Scala button', () => {
    it('renders the Import Scala button', () => {
        setProject({ name: 'X', createdAt: 0, keyRoot: 0, scaleName: 'major', tuning: { name: 'ET' } });
        render(<ProjectTab />);
        expect(screen.getByRole('button', { name: /import scala/i })).toBeInTheDocument();
    });

    it('calls importSclFile when clicked', () => {
        setProject({ name: 'X', createdAt: 0, keyRoot: 0, scaleName: 'major', tuning: { name: 'ET' } });
        render(<ProjectTab />);
        fireEvent.click(screen.getByRole('button', { name: /import scala/i }));
        expect(mockedImportScl).toHaveBeenCalledTimes(1);
    });
});

describe('ProjectTab — Mixing Pan Law', () => {
    it('renders all four pan law options with active pressed state and one-sentence guidance', () => {
        setProject({
            name: 'X',
            createdAt: 0,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: 'ET' },
            panLawDb: -4.5,
        });
        render(<ProjectTab />);

        expect(
            screen.getByText(
                'Sets how much quieter centered sounds are compared to hard-panned ones; keep -3 dB unless matching a session from another DAW.'
            )
        ).toBeInTheDocument();

        const group = screen.getByRole('group', { name: 'Pan Law' });
        expect(group).toBeInTheDocument();

        const labels = ['0 dB', '-3 dB', '-4.5 dB', '-6 dB'] as const;
        for (const label of labels) {
            const button = screen.getByRole('button', { name: label });
            expect(button).toHaveAttribute('aria-pressed', label === '-4.5 dB' ? 'true' : 'false');
        }
    });

    it('defaults active pressed state to -3 dB when panLawDb is absent', () => {
        setProject({ name: 'X', createdAt: 0, keyRoot: 0, scaleName: 'major', tuning: { name: 'ET' } });
        render(<ProjectTab />);

        expect(screen.getByRole('button', { name: '-3 dB' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: '0 dB' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('dispatches setProjectPanLaw via executeUserAppAction when an option is clicked', () => {
        setProject({
            name: 'X',
            createdAt: 0,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: 'ET' },
            panLawDb: -3,
        });
        render(<ProjectTab />);

        fireEvent.click(screen.getByRole('button', { name: '-6 dB' }));

        expect(mockedExecuteUserAppAction).toHaveBeenCalledTimes(1);
        expect(mockedExecuteUserAppAction).toHaveBeenCalledWith({
            type: 'setProjectPanLaw',
            payload: { panLawDb: -6, expectedPanLawDb: -3 },
        });
    });
});

describe('ProjectTab — Global Tuning card hover', () => {
    it('keeps its opaque base ground and lifts hover contrast on the plate in both themes', () => {
        setProject({ name: 'X', createdAt: 0, keyRoot: 0, scaleName: 'major', tuning: { name: '12-TET' } });
        render(<ProjectTab />);

        const card = screen.getByText('Global Tuning').parentElement?.parentElement;
        if (!card) {
            throw new Error('Global Tuning ChoiceCard not found');
        }
        const classNames = card.className.split(' ');
        const hoverClass = 'hover:bg-[color-mix(in_srgb,var(--color-surface-raised)_60%,var(--color-surface-base))]';

        expect(classNames).toContain('bg-surface-base');
        expect(classNames).not.toContain('hover:bg-choice-fill-hover');
        expect(classNames).toContain(hoverClass);

        for (const theme of THEMES) {
            const base = readThemeToken(theme, '--color-surface-base');
            const raised = readThemeToken(theme, '--color-surface-raised');
            const ratio = contrastRatio(mix(raised, base, 0.6), base);
            expect(ratio, theme).toBeGreaterThanOrEqual(1.05);
        }
    });
});
