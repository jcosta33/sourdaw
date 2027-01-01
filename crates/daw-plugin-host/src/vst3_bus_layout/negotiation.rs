use super::activation::{
    seed_all_possibly_active, seed_default_active_buses, seed_possibly_active_buses,
};
use super::declaration::{
    accepted_geometry, checked_audio_bus_count, declared_buses, settle_bus_info, DeclaredBus,
};
use super::geometry::{
    host_arrangement, main_bus_candidates, permitted_programme_row, refuse_unfeedable_main_bus,
    BusLayout, BusLayoutError,
};
use super::BusDirection;
use crate::traits::{AudioPort, AudioPortLayoutUnavailable, LegacyProgramme, ProgrammeBinding};
use vst3::ComPtr;
use vst3::Steinberg::Vst::{IAudioProcessor, IAudioProcessorTrait, IComponent, SpeakerArrangement};
use vst3::Steinberg::{int32, kResultOk};

pub(crate) struct NegotiatedBusLayout {
    pub geometry: BusLayout,
    pub ports: Result<Vec<AudioPort>, AudioPortLayoutUnavailable>,
    pub input_programme: Option<ProgrammeBinding>,
    pub output_programme: Option<ProgrammeBinding>,
}

/// Read the plugin's audio bus declaration, agree an arrangement the host can
/// actually feed, and freeze the result.
///
/// Seeds `active_inputs` and `active_outputs` with every `default_active` bus
/// before `refuse_unfeedable_main_bus` can return an error, every settled row
/// before `ChangedAudioBusCount` can, and every bit before any
/// `InvalidAudioBusCount` read can, so later restart passes never lose track
/// of a bus that may still be active.
///
/// # Safety
/// `component` must be initialised and inactive, and `processor` must be its
/// own audio processor: `setBusArrangements` is defined only in that state.
pub(crate) unsafe fn negotiate_bus_layout(
    component: &ComPtr<IComponent>,
    processor: &ComPtr<IAudioProcessor>,
    active_inputs: &mut u64,
    active_outputs: &mut u64,
    name: &str,
) -> Result<NegotiatedBusLayout, BusLayoutError> {
    let read_count = |direction, active_inputs: &mut u64, active_outputs: &mut u64| {
        // SAFETY: this function's contract makes the component initialised.
        match unsafe { checked_audio_bus_count(component, direction) } {
            Ok(count) => Ok(count),
            Err(count) => {
                seed_all_possibly_active(active_inputs, active_outputs);
                Err(BusLayoutError::InvalidAudioBusCount {
                    name: name.to_string(),
                    direction,
                    count,
                })
            }
        }
    };
    let input_count = read_count(BusDirection::Input, active_inputs, active_outputs)?;
    let output_count = read_count(BusDirection::Output, active_inputs, active_outputs)?;
    // SAFETY: these counts just came from the initialised component.
    let mut inputs = unsafe { declared_buses(component, BusDirection::Input, input_count) };
    // SAFETY: likewise for the output count.
    let mut outputs = unsafe { declared_buses(component, BusDirection::Output, output_count) };

    // SAFETY: this fn's contract makes `processor` the audio processor of an
    // initialised, inactive component, the state `setBusArrangements` needs.
    unsafe { negotiate_main_pair(processor, &inputs, &outputs) };

    let settled_input_count = read_count(BusDirection::Input, active_inputs, active_outputs)?;
    let settled_output_count = read_count(BusDirection::Output, active_inputs, active_outputs)?;

    // The rows and the process tables keep the declared count: a later count
    // change would leave them shorter than the component's own buses, and
    // activation would index rows the component no longer has.
    let changed = if settled_input_count != input_count {
        Some((BusDirection::Input, input_count, settled_input_count))
    } else if settled_output_count != output_count {
        Some((BusDirection::Output, output_count, settled_output_count))
    } else {
        None
    };
    if let Some((direction, declared, settled)) = changed {
        // The settled rows cannot be described after a count change, so mark
        // every row the component just reported as possibly active; a later
        // restart can clear one only when `activateBus(..., 0)` confirms it.
        seed_possibly_active_buses(active_inputs, settled_input_count);
        seed_possibly_active_buses(active_outputs, settled_output_count);
        return Err(BusLayoutError::ChangedAudioBusCount {
            name: name.to_string(),
            direction,
            declared,
            settled,
        });
    }

    // SAFETY: the component is still initialised and inactive, and both
    // settled counts were just read from it.
    let inputs_match = unsafe {
        settle_bus_info(
            component,
            BusDirection::Input,
            &mut inputs,
            settled_input_count,
        )
    };
    // SAFETY: likewise for the output count.
    let outputs_match = unsafe {
        settle_bus_info(
            component,
            BusDirection::Output,
            &mut outputs,
            settled_output_count,
        )
    };
    // SAFETY: the processor is initialised and the settled count belongs to
    // its component.
    let (input_geometry, mut input_ports) =
        unsafe { accepted_geometry(processor, &inputs, BusDirection::Input, settled_input_count) };
    // SAFETY: likewise for the output count.
    let (output_geometry, mut output_ports) = unsafe {
        accepted_geometry(
            processor,
            &outputs,
            BusDirection::Output,
            settled_output_count,
        )
    };
    let geometry = BusLayout {
        inputs: input_geometry,
        outputs: output_geometry,
    };

    seed_default_active_buses(&geometry.inputs, active_inputs);
    seed_default_active_buses(&geometry.outputs, active_outputs);
    refuse_unfeedable_main_bus(&geometry, name)?;
    let input_row = permitted_programme_row(&geometry.inputs);
    let output_row = permitted_programme_row(&geometry.outputs);
    let legacy_programme = LegacyProgramme {
        input_channels: input_row.map_or(0, |(_, channels)| channels),
        output_channels: output_row.map_or(0, |(_, channels)| channels),
    };
    let layout = if inputs_match && outputs_match {
        Ok(())
    } else {
        Err(AudioPortLayoutUnavailable::ChangedDuringNegotiation { legacy_programme })
    };
    let (input_programme, output_programme, ports) = match layout {
        Ok(()) => {
            let input = input_row
                .and_then(|row| ProgrammeBinding::bind(row, BusDirection::Input, &mut input_ports));
            let output = output_row.and_then(|row| {
                ProgrammeBinding::bind(row, BusDirection::Output, &mut output_ports)
            });
            input_ports.extend(output_ports);
            (input, output, Ok(input_ports))
        }
        Err(reason) => (
            input_row.map(ProgrammeBinding::legacy),
            output_row.map(ProgrammeBinding::legacy),
            Err(reason),
        ),
    };
    Ok(NegotiatedBusLayout {
        geometry,
        ports,
        input_programme,
        output_programme,
    })
}

/// Read back the settled rows and widths without proposing new arrangements.
///
/// # Safety
/// Both interfaces must belong to the same initialised instance, accessed
/// exclusively on the host UI thread.
pub(crate) unsafe fn readback_matches(
    component: &ComPtr<IComponent>,
    processor: &ComPtr<IAudioProcessor>,
    layout: &BusLayout,
    ports: &[AudioPort],
) -> bool {
    let mut offset = 0;
    for (direction, expected) in [
        (BusDirection::Input, &layout.inputs),
        (BusDirection::Output, &layout.outputs),
    ] {
        // SAFETY: the component and processor are initialised and exclusive.
        let Ok(count) = (unsafe { checked_audio_bus_count(component, direction) }) else {
            return false;
        };
        if count as usize != expected.len() {
            return false;
        }
        // SAFETY: the count just came from the initialised component.
        let declared = unsafe { declared_buses(component, direction, count) };
        // SAFETY: the declarations just came from this processor's component.
        let (geometry, readback) =
            unsafe { accepted_geometry(processor, &declared, direction, count) };
        let expected_ports = &ports[offset..offset + expected.len()];
        if geometry != *expected
            || readback.iter().zip(expected_ports).any(|(now, old)| {
                now.name != old.name
                    || now.role != old.role
                    || now.channels != old.channels
                    || now.availability.as_ref().err() != old.availability.as_ref().err()
            })
        {
            return false;
        }
        offset += expected.len();
    }
    true
}

/// State the host's main-bus widths, trying each candidate until the plugin
/// accepts one.
///
/// Non-main buses are stated at the arrangement the plugin already declared:
/// this host feeds them nothing, and asking a plugin to drop a sidechain it
/// declared is a change it has every right to refuse — which would lose the
/// main pair along with it.
///
/// # Safety
/// `processor` must be the audio processor of an initialised, inactive
/// component, the only state in which `setBusArrangements` is defined.
unsafe fn negotiate_main_pair(
    processor: &ComPtr<IAudioProcessor>,
    inputs: &[DeclaredBus],
    outputs: &[DeclaredBus],
) {
    let input_widths = main_bus_candidates(main_declared_channels(inputs));
    let output_widths = main_bus_candidates(main_declared_channels(outputs));
    let attempts = input_widths.len().max(output_widths.len()).max(1);

    for attempt in 0..attempts {
        let mut requested_inputs =
            requested_arrangements(inputs, input_widths.get(attempt).copied());
        let mut requested_outputs =
            requested_arrangements(outputs, output_widths.get(attempt).copied());

        // SAFETY: the processor is initialised and inactive by this fn's
        // contract; both pointers come from live local `Vec`s whose lengths are
        // passed beside them, and the plugin only reads them during the call.
        let accepted = unsafe {
            processor.setBusArrangements(
                requested_inputs.as_mut_ptr(),
                requested_inputs.len() as int32,
                requested_outputs.as_mut_ptr(),
                requested_outputs.len() as int32,
            )
        };
        if accepted == kResultOk {
            return;
        }
    }
}

fn main_declared_channels(buses: &[DeclaredBus]) -> usize {
    buses
        .iter()
        .find(|bus| bus.is_main)
        .map_or(0, |bus| bus.channels)
}

pub(super) fn requested_arrangements(
    buses: &[DeclaredBus],
    main_width: Option<usize>,
) -> Vec<SpeakerArrangement> {
    let mut seen_main = false;
    buses
        .iter()
        .map(|bus| {
            if bus.is_main && !seen_main {
                seen_main = true;
                if let Some(width) = main_width {
                    return host_arrangement(width);
                }
            }
            bus.arrangement
        })
        .collect()
}
