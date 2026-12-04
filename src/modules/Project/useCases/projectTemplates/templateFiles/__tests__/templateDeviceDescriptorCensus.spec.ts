/**
 * Device-type census over every project template file.
 *
 * A template track whose `device.type` resolves to no descriptor ships degraded:
 * the engine finds no parameters and no contract for it, whatever the template
 * author intended. That is exactly the shape of writing a factory preset id
 * (e.g. `factory-bass-sub`) into `deviceType` — the id names a SoundPreset, not
 * a plugin — so this spec refuses it by resolving every device of every track
 * every template finalizes against the same registries the app resolves
 * against: the plugin descriptor registry (`getPluginById`) and the registered
 * Faust DSP modules (`isFaustModule`, populated by the same registrations app
 * initialization performs).
 *
 * A device's `parameterValues` keys are held to the same standard: a key the
 * descriptor does not declare never reaches the device, which then renders its
 * default. A device with no descriptor fails this check rather than skipping it,
 * so no template device escapes key validation (the EDM and rock Brickwall limiters once wrote `threshold` for
 * `lim-threshold`).
 *
 * Template files are discovered by glob so a newly added file joins the census
 * without being registered here.
 */

import { describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { getFactoryPresets, getPluginById } from '#/modules/Arrangement/useCases';
import { registerBuiltinFaustDSP, isFaustModule } from '#/modules/PluginHost/useCases';
import { registerProSynthInstruments } from '#/modules/Synth/useCases';

import type { Track } from '#/modules/Arrangement/stores';

const finalizedTrackLists: Track[][] = [];

vi.mock('../../templateHelpers/finalizeTemplate', () => ({
    finalizeTemplate: vi.fn(async (input: { tracks: Track[] }) => {
        finalizedTrackLists.push(input.tracks);
    }),
}));

// Direct children of templateFiles/ only: `*` does not cross into `__tests__/`.
const templateFileModules = import.meta.glob('../*.ts', { eager: true });

registerBuiltinFaustDSP();
registerProSynthInstruments();
registerDeviceEnginePorts();

type TemplateCreate = () => Promise<void>;

function isTemplateCreate(value: unknown): value is TemplateCreate {
    return typeof value === 'function';
}

function isModuleExports(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function templateCreateFunctions(): Array<{ fileName: string; create: TemplateCreate }> {
    return Object.entries(templateFileModules).map(([fileName, module]) => {
        if (!isModuleExports(module)) {
            throw new Error(`${fileName} must be an eager template module`);
        }
        const creates = Object.values(module).filter(isTemplateCreate);
        const [create] = creates;
        if (create === undefined || creates.length !== 1) {
            throw new Error(`${fileName} must export exactly one template create function, found ${creates.length}`);
        }
        return { fileName, create };
    });
}

function resolvesToDescriptor(deviceType: string): boolean {
    return getPluginById(deviceType) !== undefined || isFaustModule(deviceType);
}

describe('project template device descriptor census', () => {
    it('resolves every device of every template file to a known descriptor', async () => {
        const templates = templateCreateFunctions();
        expect(templates).not.toHaveLength(0);

        const failures: string[] = [];
        for (const { fileName, create } of templates) {
            finalizedTrackLists.length = 0;
            await create();

            if (finalizedTrackLists.length !== 1) {
                failures.push(`${fileName}: finalized ${finalizedTrackLists.length} track lists, expected 1`);
                continue;
            }
            const unresolved = (finalizedTrackLists[0] ?? []).flatMap((track) =>
                track.devices
                    .filter((device) => !resolvesToDescriptor(device.type))
                    .map((device) => `${track.name} / ${device.name}: ${device.type}`)
            );
            if (unresolved.length > 0) {
                failures.push(`${fileName}: ${unresolved.join(', ')}`);
            }
        }
        expect(failures.join('\n'), 'template devices that resolve to no descriptor').toBe('');
    });

    it('stores only parameter ids the device descriptor declares', async () => {
        const failures: string[] = [];
        for (const { fileName, create } of templateCreateFunctions()) {
            finalizedTrackLists.length = 0;
            await create();

            for (const track of finalizedTrackLists[0] ?? []) {
                for (const device of track.devices) {
                    const descriptor = getPluginById(device.type);
                    if (descriptor === undefined) {
                        failures.push(
                            `${fileName}: ${track.name} / ${device.name} (${device.type}): no descriptor to check parameter keys against`
                        );
                        continue;
                    }
                    const declared = new Set(descriptor.parameters.map((parameter) => parameter.id));
                    const undeclared = Object.keys(device.parameterValues).filter((key) => !declared.has(key));
                    if (undeclared.length > 0) {
                        failures.push(
                            `${fileName}: ${track.name} / ${device.name} (${device.type}): ${undeclared.join(', ')}`
                        );
                    }
                }
            }
        }
        expect(failures.join('\n'), 'template parameter keys the descriptor does not declare').toBe('');
    });

    it('keeps the Ambient Shimmer Pad device chain equal to the factory FM pad preset', async () => {
        const preset = getFactoryPresets().find((candidate) => candidate.id === 'factory-faust-fm-pad');
        if (preset === undefined) {
            throw new Error('factory preset factory-faust-fm-pad must exist');
        }
        const ambient = templateCreateFunctions().find(({ fileName }) => fileName === '../ambient.ts');
        if (ambient === undefined) {
            throw new Error('the census must discover the ambient template file');
        }

        finalizedTrackLists.length = 0;
        await ambient.create();
        const shimmer = (finalizedTrackLists[0] ?? []).find((track) => track.name === 'Shimmer Pad');
        if (shimmer === undefined) {
            throw new Error('the Ambient template must contain a Shimmer Pad track');
        }

        expect(shimmer.devices.map(({ type, name, parameterValues }) => ({ type, name, parameterValues }))).toEqual(
            preset.devices.map(({ type, name, parameterValues }) => ({ type, name, parameterValues }))
        );
    });
});
