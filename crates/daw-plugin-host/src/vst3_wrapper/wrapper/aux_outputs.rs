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

    fn is_routable_aux_output_port(
        &self,
        output_ports: &[AudioPort],
        row: usize,
        port: &AudioPort,
    ) -> Option<(usize, &str)> {
        if port.direction != AudioPortDirection::Output
            || port.role != Some(AudioPortRole::Auxiliary)
            || self.bus_layout.outputs.get(row).is_none_or(|bus| bus.is_main)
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
                    layout_generation: self.aux_output_generation,
                })
            })
            .collect()
    }

    pub(crate) fn resolve_aux_output_by_name(&self, port_name: &str) -> Option<(usize, usize, u64)> {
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
        Some((row, channels, self.aux_output_generation))
    }

    pub(crate) fn prepare_aux_output_by_name(
        &mut self,
        port_name: &str,
    ) -> Result<Option<PreparedVst3AuxOutput>, Vst3Error> {
        let Some((row, channels, layout_generation)) = self.resolve_aux_output_by_name(port_name)
        else {
            return Ok(None);
        };
        if let Some(active) = self
            .aux_outputs
            .iter()
            .flatten()
            .find(|active| active.row == row)
        {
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
        let Some(slot) = self.aux_outputs.iter().position(Option::is_none) else {
            return Ok(None);
        };
        let Some(processor) = self.processor.clone() else {
            return Ok(None);
        };
        let expected_latency = self.latency_samples();
        self.deactivate_component()?;
        if !self.detector_readback_matches(&processor)
            || !self.set_output_bus_active(row, true)
            || !self.enable_detector_configuration(&processor, expected_latency)
        {
            self.restore_aux_output_addition(&processor, row, expected_latency)?;
            return Err(Vst3Error::AuxOutputSetupRefused {
                name: self.instance.name().to_string(),
            });
        }

        let identity = Vst3LiveAudioPortId::new();
        self.aux_outputs[slot] = Some(ActiveVst3AuxOutput {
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
        let Some(active) = self.aux_outputs.get(rollback.slot).and_then(|slot| *slot) else {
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
        if self.detector_readback_matches(&processor)
            && self.set_output_bus_active(rollback.row, false)
            && self.enable_detector_configuration(&processor, rollback.latency)
        {
            self.aux_outputs[rollback.slot] = None;
            let input_len = self.bus_layout.inputs.len();
            if let Ok(ports) = &mut self.audio_ports {
                if let Some(port) = ports.get_mut(input_len + rollback.row) {
                    port.availability = Ok(AudioPortIdentity::Vst3Live(Vst3LiveAudioPortId::new()));
                    port.connection = AudioPortConnection::Disconnected;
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
                .iter()
                .flatten()
                .any(|active| active.identity.token() == token)
    }

    pub(crate) fn aux_output_layout_generation(&self) -> u64 {
        self.aux_output_generation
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

    fn restore_aux_output_addition(
        &mut self,
        processor: &ComPtr<IAudioProcessor>,
        attempted_row: usize,
        expected_latency: u32,
    ) -> Result<(), Vst3Error> {
        if let Err(reason) = self.deactivate_component() {
            self.report_layout_refusal(&reason);
            return Err(reason);
        }
        if self.detector_readback_matches(processor)
            && self.set_output_bus_active(attempted_row, false)
            && self.enable_detector_configuration(processor, expected_latency)
        {
            self.processing_start_refusals = 0;
            self.processing.request_start();
            Ok(())
        } else {
            self.restart_component(0)
        }
    }
}
