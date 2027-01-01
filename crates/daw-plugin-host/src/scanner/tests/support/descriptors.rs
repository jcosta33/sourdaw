use crate::scanner::{ScannedDescriptor, ScannedParameterDescriptor};

pub(crate) fn parameter_named(id: u32, name: &str) -> ScannedParameterDescriptor {
    ScannedParameterDescriptor {
        id,
        name: name.to_string(),
        module: None,
        min_value: 0.0,
        max_value: 1.0,
        default_value: 0.0,
        is_automatable: true,
        is_modulatable: false,
        is_stepped: false,
        is_enum: false,
    }
}

pub(crate) fn bundle_descriptor() -> ScannedDescriptor {
    ScannedDescriptor {
        format: "clap".to_string(),
        name: None,
        vendor: String::new(),
        descriptor_id: String::new(),
        version: String::new(),
        category: String::new(),
        parameters: None,
        parameter_metadata_reason: None,
        capabilities: None,
    }
}

pub(crate) fn features(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| value.to_string()).collect()
}
