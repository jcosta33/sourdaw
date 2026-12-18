import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';

import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { type AutomationRecordingPolicy } from '#/modules/Automation/events';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { getDrumPreviewBranchHandlers } from '#/modules/CrdtDocument/useCases';
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';

import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import {
    executableAppActionDescriptors,
    type ExecutableAppAction,
    type ExecutableAppActionMutationIdentityArgument,
    type ExecutableProviderAction,
} from '../executableAppActionRegistry';
import { getCommandHandler } from '../getCommandHandler';
import { getExecutableCommandRegistrations } from '../getExecutableCommandRegistrations';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';

describe('command registry completeness', () => {
    beforeEach(() => {
        clearHandlerRegistry();
        registerProductionCommandHandlers([
            getArrangementHandlers(),
            getAudioRenderingHandlers(),
            getAutomationHandlers(),
            getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
            getMidiNoteTransformHandlers(),
            getChordTrackHandlers(),
            getMidiGrooveHandlers(),
            getChordTrackHandlers(),
            getProjectHandlers(),
            getTransportHandlers(),
            getYeastHandlers(),
        ]);
    });

    afterEach(() => {
        clearHandlerRegistry();
    });

    it('derives one complete duplicate-free production registration for every executable command', () => {
        const registrations = getExecutableCommandRegistrations();

        expect(registrations.map((registration) => registration.actionType)).toEqual(
            executableAppActionDescriptors.map((descriptor) => descriptor.actionType)
        );
        expect(new Set(registrations.map((registration) => registration.actionType)).size).toBe(registrations.length);
        for (const registration of registrations) {
            const descriptor = executableAppActionDescriptors.find(
                (candidate) => candidate.actionType === registration.actionType
            );
            expect(registration).toMatchObject({
                toolDescription: descriptor?.description,
                targetChecks: descriptor?.targetRules,
                risk: descriptor?.risk,
            });
            expect(registration.mutationIdempotent).toBeTypeOf('boolean');
            expect(Array.isArray(registration.mutationIdentityRules)).toBe(true);
            for (const identityRule of registration.mutationIdentityRules) {
                const fallbackArguments: readonly ExecutableAppActionMutationIdentityArgument[] =
                    'fallbackArguments' in identityRule ? identityRule.fallbackArguments : [];
                const identityArgumentGroups: readonly (readonly ExecutableAppActionMutationIdentityArgument[])[] = [
                    identityRule.arguments,
                    fallbackArguments,
                ];
                for (const identityArguments of identityArgumentGroups) {
                    expect(new Set(identityArguments.map((rule) => rule.argument)).size).toBe(identityArguments.length);
                    for (const identityArgument of identityArguments) {
                        if (identityArgument.source === 'app-derived') {
                            expect(descriptor?.parameters.properties).not.toHaveProperty(identityArgument.argument);
                            expect(identityArgument.targetCapabilities.length).toBeGreaterThan(0);
                            expect(
                                identityArgument.targetCapabilities.some((capability) =>
                                    descriptor?.targetRules.some((targetRule) => targetRule.capability === capability)
                                )
                            ).toBe(true);
                            continue;
                        }
                        expect(descriptor?.parameters.properties).toHaveProperty(identityArgument.argument);
                    }
                }
            }
            expect(registration.providerSchema).toBe(descriptor?.parameters);
            expect(registration.handler.execute).toBeTypeOf('function');
            expect(registration.receiptDescription).toBe(registration.handler.describe);
            expect(registration.confirmation.required).toBe(registration.risk !== 'bounded-reversible');
            expect(registration.inverseOrCompensation.undoable).toBe(registration.handler.undoable);
            expect(registration.inverseOrCompensation.describe).toBe(registration.handler.describe);
            expect(registration.inverseOrCompensation.prepareAbort).toBe(registration.handler.prepareAbort);
            expect(registration.inverseOrCompensation.requiresAbortCompensation).toBe(
                registration.handler.requiresAbortCompensation ?? true
            );
        }
        const gainRegistration = registrations.find((registration) => registration.actionType === 'setTrackGain');
        expect(gainRegistration?.runtimeSchema.validate({ trackId: 'track-vocal', gain: 0.7, expectedGain: 1 })).toBe(
            true
        );
        expect(gainRegistration?.runtimeSchema.validate({ trackId: 'track-vocal', gain: 0.7 })).toBe(false);
        expect(registrations.some((registration) => registration.noOpDetector !== undefined)).toBe(true);
        expect(registrations.some((registration) => registration.inverseOrCompensation.undoable)).toBe(true);
        expect(
            registrations.some((registration) => registration.inverseOrCompensation.prepareAbort !== undefined)
        ).toBe(true);

        const action = {
            type: 'setTrackGain',
            payload: { trackId: 'track-vocal', gain: 0.7, expectedGain: 1 },
        } as const;
        expect(getCommandHandler(action)).toBe(
            registrations.find((registration) => registration.actionType === action.type)?.handler
        );
    });

    it('marks duplicateClip parent-track scope as app-derived rather than provider payload', () => {
        const registration = getExecutableCommandRegistrations().find(
            (candidate) => candidate.actionType === 'duplicateClip'
        );
        const descriptor = executableAppActionDescriptors.find((candidate) => candidate.actionType === 'duplicateClip');

        expect(descriptor?.parameters.properties).not.toHaveProperty('parentTrackIds');
        expect(registration?.mutationIdentityRules).toContainEqual({
            arguments: [
                {
                    argument: 'parentTrackIds',
                    cardinality: 'many',
                    source: 'app-derived',
                    targetCapabilities: ['clip', 'editable-clip', 'editable-audio-clip', 'editable-midi-clip'],
                },
            ],
            destructive: false,
            resourceFamily: 'track',
            resourceReferenceOnly: true,
        });
    });

    it('fails closed when an executable descriptor has no production handler registration', () => {
        clearHandlerRegistry();

        expect(() => registerProductionCommandHandlers([getArrangementHandlers()])).toThrow(
            'Executable command is not completely registered'
        );
    });

    it('derives the executable compile-time action union from the canonical descriptor registry', () => {
        type DescriptorActionType = (typeof executableAppActionDescriptors)[number]['actionType'];

        type GainProviderAction = Extract<ExecutableProviderAction, { type: 'setTrackGain' }>;
        type GainAppAction = Extract<ExecutableAppAction, { type: 'setTrackGain' }>;

        expectTypeOf<ExecutableAppAction['type']>().toEqualTypeOf<DescriptorActionType>();
        // The app payload carries the recording policy and the provider payload
        // does not, which is what keeps a planner from selecting it. Both offer
        // the same three level forms: a planner that could only state a linear
        // amplitude would be converting decibels itself.
        expectTypeOf<GainProviderAction['payload']>().toEqualTypeOf<{
            trackId: string;
            gain?: number;
            gainDb?: number;
            deltaDb?: number;
        }>();
        // The app payload states its level in one of three forms; the guard is
        // required whichever form asked, because every caller measures the
        // fader before it moves it.
        expectTypeOf<GainAppAction['payload']>().toEqualTypeOf<{
            trackId: string;
            gain?: number;
            gainDb?: number;
            deltaDb?: number;
            expectedGain: number;
            automationRecordingPolicy?: AutomationRecordingPolicy;
        }>();
    });
});
