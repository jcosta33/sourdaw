//! VST3 auxiliary output discovery, bus activation, and lifecycle helpers.

use super::*;

impl super::Vst3Wrapper {
    pub(in crate::vst3_wrapper) fn can_route_aux_outputs(&self) -> bool {
        self.activated
            && self.is_instrument
            && self.layout_refusal.is_none()
            && !self.has_pending_latency_change()
            && self.latency_samples() == 0
            && !self.instance.host.state.component_restart_pending()
            && self.output_programme.is_some()
    }

    fn is_routable_aux_output_port<'a>(
        &self,
        output_ports: &[AudioPort],
        row: usize,
        port: &'a AudioPort,
    ) -> Option<(usize, &'a str)> {
        if port.direction != AudioPortDirection::Output
            || port.role != Some(AudioPortRole::Auxiliary)
            || self
                .bus_layout
                .outputs
                .get(row)
                .is_none_or(|bus| bus.is_main)
        {
            return None;
        }
        let channels = match port.channels {
            Some(channels @ (1 | 2)) => channels,
            _ => return None,
        };
        if self.bus_layout.outputs[row].channels != channels {
            return None;
        }
        if !matches!(port.availability, Ok(AudioPortIdentity::Vst3Live(_))) {
            return None;
        }
        let name = port.name.as_deref().filter(|name| !name.is_empty())?;
        let has_duplicate = output_ports
            .iter()
            .enumerate()
            .any(|(other_row, other)| other_row != row && other.name.as_deref() == Some(name));
        if has_duplicate {
            return None;
        }
        Some((channels, name))
    }

    pub(crate) fn routable_aux_outputs(&self) -> Vec<Vst3AuxOutputOption> {
        if !self.can_route_aux_outputs() {
            return Vec::new();
        }
        let Ok(ports) = &self.audio_ports else {
            return Vec::new();
        };
        let input_len = self.bus_layout.inputs.len();
        let Some(output_ports) = ports.get(input_len..) else {
            return Vec::new();
        };
        if output_ports.len() != self.bus_layout.outputs.len() {
            return Vec::new();
        }
        output_ports
            .iter()
            .enumerate()
            .filter_map(|(row, port)| {
                let (channel_count, name) =
                    self.is_routable_aux_output_port(output_ports, row, port)?;
                Some(Vst3AuxOutputOption {
                    port_name: name.to_string(),
                    channel_count,
                    layout_generation: self.aux_outputs.generation,
                })
            })
            .collect()
    }

    pub(crate) fn resolve_aux_output_by_name(
        &self,
        port_name: &str,
    ) -> Option<(usize, usize, u64)> {
        if port_name.is_empty() || !self.can_route_aux_outputs() {
            return None;
        }
        let ports = self.audio_ports.as_ref().ok()?;
        let input_len = self.bus_layout.inputs.len();
        let output_ports = ports.get(input_len..)?;
        if output_ports.len() != self.bus_layout.outputs.len() {
            return None;
        }
        let matches: Vec<(usize, &AudioPort)> = output_ports
            .iter()
            .enumerate()
            .filter(|(_, port)| port.name.as_deref() == Some(port_name))
            .collect();
        let &[(row, port)] = matches.as_slice() else {
            return None;
        };
        let (channels, _) = self.is_routable_aux_output_port(output_ports, row, port)?;
        Some((row, channels, self.aux_outputs.generation))
    }

    pub(crate) fn prepare_aux_output_by_name(
        &mut self,
        port_name: &str,
        retain_rows: &[usize],
    ) -> Result<Option<PreparedVst3AuxOutput>, Vst3Error> {
        let Some((row, channels, layout_generation)) = self.resolve_aux_output_by_name(port_name)
        else {
            return Ok(None);
        };
        let mut stale_entries: [Option<(usize, ActiveVst3AuxOutput)>; MAX_VST3_AUX_OUTPUTS] =
            [None; MAX_VST3_AUX_OUTPUTS];
        let mut stale_count = 0usize;
        for (slot_index, active) in self.aux_outputs.active.iter().enumerate() {
            let Some(active) = *active else {
                continue;
            };
            if active.row != row && !retain_rows.contains(&active.row) {
                stale_entries[stale_count] = Some((slot_index, active));
                stale_count += 1;
            }
        }
        let existing = self
            .aux_outputs
            .active
            .iter()
            .enumerate()
            .find_map(|(index, active)| {
                active
                    .filter(|active| active.row == row)
                    .map(|active| (index, active))
            });
        if let Some((_, active)) = existing {
            if stale_count == 0 {
                return Ok(Some(PreparedVst3AuxOutput {
                    binding: Vst3AuxOutputBinding {
                        token: active.identity.token(),
                        channels: active.channels,
                    },
                    layout_generation,
                    row,
                    rollback: None,
                }));
            }
        }
        let Some(slot) = existing
            .map(|(slot_index, _)| slot_index)
            .or_else(|| self.aux_outputs.active.iter().position(Option::is_none))
            .or_else(|| stale_entries[0].map(|(slot_index, _)| slot_index))
        else {
            return Ok(None);
        };
        let Some(processor) = self.processor.clone() else {
            return Ok(None);
        };
        let previous_aux_outputs = self.aux_outputs.active;
        let expected_latency = self.latency_samples();
        self.deactivate_component()?;
        let mut ok = self.detector_readback_matches(&processor);
        let mut deactivated_stale = [None; MAX_VST3_AUX_OUTPUTS];
        if ok {
            for (index, entry) in stale_entries.iter().enumerate() {
                let Some((_, stale)) = entry else {
                    continue;
                };
                if !self.set_output_bus_active(stale.row, false) {
                    ok = false;
                    break;
                }
                deactivated_stale[index] = Some(stale.row);
            }
        }
        let mut attempted_target = false;
        if ok && existing.is_none() {
            attempted_target = true;
            if !self.set_output_bus_active(row, true) {
                ok = false;
            }
        }
        if ok && !self.enable_detector_configuration(&processor, expected_latency) {
            ok = false;
        }
        if !ok {
            self.restore_aux_output_change(
                &processor,
                attempted_target.then_some(row),
                &deactivated_stale,
                expected_latency,
            )?;
            return Err(Vst3Error::AuxOutputSetupRefused {
                name: self.instance.name().to_string(),
            });
        }

        for (stale_slot, stale) in stale_entries.into_iter().flatten() {
            self.aux_outputs.active[stale_slot] = None;
            self.reset_aux_output_port(stale.row);
        }
        let identity = if let Some((_, active)) = existing {
            active.identity
        } else {
            let identity = Vst3LiveAudioPortId::new();
            self.aux_outputs.active[slot] = Some(ActiveVst3AuxOutput {
                row,
                identity,
                channels,
            });
            let input_len = self.bus_layout.inputs.len();
            if let Ok(ports) = &mut self.audio_ports {
                if let Some(port) = ports.get_mut(input_len + row) {
                    port.availability = Ok(AudioPortIdentity::Vst3Live(identity));
                    port.connection = AudioPortConnection::AuxReturn;
                }
            }
            identity
        };
        self.processing_start_refusals = 0;
        self.processing.request_start();
        Ok(Some(PreparedVst3AuxOutput {
            binding: Vst3AuxOutputBinding {
                token: identity.token(),
                channels,
            },
            layout_generation,
            row,
            rollback: Some(AuxOutputRollback {
                row,
                slot,
                latency: expected_latency,
                previous_aux_outputs,
            }),
        }))
    }

    pub(crate) fn discard_aux_output(
        &mut self,
        preparation: PreparedVst3AuxOutput,
    ) -> Result<(), Vst3Error> {
        let Some(rollback) = preparation.rollback else {
            return Ok(());
        };
        let Some(active) = self
            .aux_outputs
            .active
            .get(rollback.slot)
            .and_then(|slot| *slot)
        else {
            return Ok(());
        };
        if active.identity.token() != preparation.binding.token || active.row != rollback.row {
            return Ok(());
        }
        let Some(processor) = self.processor.clone() else {
            return Ok(());
        };
        if let Err(reason) = self.deactivate_component() {
            self.report_layout_refusal(&reason);
            return Err(reason);
        }
        let mut ok = self.detector_readback_matches(&processor);
        if ok {
            for current in self.aux_outputs.active.into_iter().flatten() {
                if !rollback
                    .previous_aux_outputs
                    .iter()
                    .flatten()
                    .any(|prev| prev.row == current.row)
                    && !self.set_output_bus_active(current.row, false)
                {
                    ok = false;
                    break;
                }
            }
        }
        if ok {
            for prev in rollback.previous_aux_outputs.into_iter().flatten() {
                if !self
                    .aux_outputs
                    .active
                    .iter()
                    .flatten()
                    .any(|current| current.row == prev.row)
                    && !self.set_output_bus_active(prev.row, true)
                {
                    ok = false;
                    break;
                }
            }
        }
        if ok && self.enable_detector_configuration(&processor, rollback.latency) {
            let current_aux = self.aux_outputs.active;
            self.aux_outputs.active = rollback.previous_aux_outputs;
            for current in current_aux.into_iter().flatten() {
                if !rollback
                    .previous_aux_outputs
                    .iter()
                    .flatten()
                    .any(|prev| prev.row == current.row)
                {
                    self.reset_aux_output_port(current.row);
                }
            }
            let input_len = self.bus_layout.inputs.len();
            if let Ok(ports) = &mut self.audio_ports {
                for prev in rollback.previous_aux_outputs.into_iter().flatten() {
                    if let Some(port) = ports.get_mut(input_len + prev.row) {
                        port.availability = Ok(AudioPortIdentity::Vst3Live(prev.identity));
                        port.connection = AudioPortConnection::AuxReturn;
                    }
                }
            }
            self.processing_start_refusals = 0;
            self.processing.request_start();
            Ok(())
        } else {
            self.restart_component(0)
        }
    }

    pub(crate) fn has_aux_output(&self, token: u64) -> bool {
        self.activated
            && self.layout_refusal.is_none()
            && !self.instance.host.state.component_restart_pending()
            && self
                .aux_outputs
                .active
                .iter()
                .flatten()
                .any(|active| active.identity.token() == token)
    }

    pub(crate) fn aux_output_layout_generation(&self) -> u64 {
        self.aux_outputs.generation
    }

    pub(in crate::vst3_wrapper) fn set_output_bus_active(
        &mut self,
        row: usize,
        active: bool,
    ) -> bool {
        let bit = (row < u64::BITS as usize).then(|| 1u64 << row);
        if active {
            if let Some(mask) = bit {
                self.active_output_buses |= mask;
            }
        }
        // SAFETY: only called while inactive and with exclusive UI-thread
        // control, using an output row from the previously verified layout.
        if unsafe {
            self.instance.component().activateBus(
                MediaTypes_::kAudio as int32,
                BusDirections_::kOutput as int32,
                row as int32,
                u8::from(active),
            )
        } != kResultOk
        {
            return false;
        }
        if !active {
            if let Some(mask) = bit {
                self.active_output_buses &= !mask;
            }
        }
        true
    }

    fn reset_aux_output_port(&mut self, row: usize) {
        let input_len = self.bus_layout.inputs.len();
        if let Ok(ports) = &mut self.audio_ports {
            if let Some(port) = ports.get_mut(input_len + row) {
                port.availability = Ok(AudioPortIdentity::Vst3Live(Vst3LiveAudioPortId::new()));
                port.connection = AudioPortConnection::Disconnected;
            }
        }
    }

    fn restore_aux_output_change(
        &mut self,
        processor: &ComPtr<IAudioProcessor>,
        attempted_target: Option<usize>,
        deactivated_stale: &[Option<usize>; MAX_VST3_AUX_OUTPUTS],
        expected_latency: u32,
    ) -> Result<(), Vst3Error> {
        if let Err(reason) = self.deactivate_component() {
            self.report_layout_refusal(&reason);
            return Err(reason);
        }
        let mut ok = self.detector_readback_matches(processor);
        if ok {
            if let Some(row) = attempted_target {
                ok &= self.set_output_bus_active(row, false);
            }
        }
        if ok {
            for stale_row in deactivated_stale.iter().flatten() {
                if !self.set_output_bus_active(*stale_row, true) {
                    ok = false;
                    break;
                }
            }
        }
        if ok && self.enable_detector_configuration(processor, expected_latency) {
            self.processing_start_refusals = 0;
            self.processing.request_start();
            Ok(())
        } else {
            self.restart_component(0)
        }
    }
}
