use crate::schema::{DocId, DOC_PREFIX_ROOT};

/// Why a `DocumentStore` operation failed.
///
/// Automerge's error is boxed because it is several times larger than every
/// other variant, and each `Result` the store returns would carry its size.
///
/// `Display` is the message the renderer receives through the collaboration
/// commands, so rewording a variant changes what TypeScript sees.
#[derive(Debug)]
pub enum DocumentStoreError {
    /// Writing a fixed project key while creating the project failed.
    WriteProjectKey {
        key: &'static str,
        source: Box<automerge::AutomergeError>,
    },
    /// The bundle holds `root` and other ids that shadow it, sorted.
    MultipleRootDocuments { shadowing: Vec<DocId> },
    /// The bundle holds no `root`, only ids that shadow it, sorted.
    OnlyShadowingRootDocuments { shadowing: Vec<DocId> },
    /// No document with this id is in the store.
    DocumentNotFound { doc_id: DocId },
    /// Automerge refused a remote change.
    ApplyChange(Box<automerge::AutomergeError>),
    /// Automerge refused to merge another document into a local one.
    Merge(Box<automerge::AutomergeError>),
    /// A bundle record is not a loadable Automerge document.
    LoadDocument {
        doc_id: DocId,
        source: Box<automerge::AutomergeError>,
    },
    /// The bundle has no root document.
    MissingRootDocument,
    /// Merging a bundle record into its existing document failed.
    MergeDocument {
        doc_id: DocId,
        source: Box<automerge::AutomergeError>,
    },
    /// The store has no root document.
    RootDocumentNotFound,
    /// The root document could not be serialized to JSON.
    SerializeRoot(serde_json::Error),
    /// A child document could not be serialized to JSON.
    SerializeDocument {
        doc_id: DocId,
        source: serde_json::Error,
    },
}

impl std::fmt::Display for DocumentStoreError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::WriteProjectKey { key, source } => {
                write!(formatter, "Failed to write project key '{key}': {source}")
            }
            Self::MultipleRootDocuments { shadowing } => write!(
                formatter,
                "Bundle carries more than one root document: {DOC_PREFIX_ROOT}, {}",
                shadowing.join(", ")
            ),
            Self::OnlyShadowingRootDocuments { shadowing } => write!(
                formatter,
                "Bundle carries no root document, only ids shadowing it: {}",
                shadowing.join(", ")
            ),
            Self::DocumentNotFound { doc_id } => {
                write!(formatter, "Document not found: {doc_id}")
            }
            Self::ApplyChange(source) => write!(formatter, "Failed to apply change: {source}"),
            Self::Merge(source) => write!(formatter, "Failed to merge: {source}"),
            Self::LoadDocument { doc_id, source } => {
                write!(formatter, "Failed to load document {doc_id}: {source}")
            }
            Self::MissingRootDocument => formatter.write_str("Bundle missing root document"),
            Self::MergeDocument { doc_id, source } => {
                write!(formatter, "Failed to merge document {doc_id}: {source}")
            }
            Self::RootDocumentNotFound => formatter.write_str("Root document not found"),
            Self::SerializeRoot(source) => {
                write!(formatter, "Failed to serialize root doc: {source}")
            }
            Self::SerializeDocument { doc_id, source } => {
                write!(formatter, "Failed to serialize doc {doc_id}: {source}")
            }
        }
    }
}

impl std::error::Error for DocumentStoreError {}

/// Attach the key being written to an Automerge failure.
///
/// Project creation writes a fixed set of keys and the rest of the system
/// assumes every one of them exists. A write that fails must surface here, with
/// the key named, rather than leave a document that is missing a collection the
/// first projection will look for.
pub(super) fn wrote<T>(
    result: Result<T, automerge::AutomergeError>,
    key: &'static str,
) -> Result<T, DocumentStoreError> {
    result.map_err(|source| DocumentStoreError::WriteProjectKey {
        key,
        source: Box::new(source),
    })
}

pub(super) fn document_not_found(doc_id: &str) -> DocumentStoreError {
    DocumentStoreError::DocumentNotFound {
        doc_id: doc_id.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use automerge::AutoCommit;

    use crate::schema::KEY_TRACKS;

    /// The renderer receives these messages verbatim through the collaboration
    /// commands, so each variant's text is pinned byte for byte.
    #[test]
    fn errors_print_the_messages_the_renderer_receives() {
        // `AutoCommit` is not `Debug`, so `expect_err` is unavailable.
        let automerge_error = || match AutoCommit::load(b"not an automerge document") {
            Ok(_) => panic!("garbage bytes must not load"),
            Err(error) => Box::new(error),
        };
        let automerge_text = automerge_error().to_string();
        let json_error = || {
            serde_json::from_str::<serde_json::Value>("{")
                .expect_err("an unterminated object must not parse")
        };
        let json_text = json_error().to_string();

        let cases = [
            (
                DocumentStoreError::WriteProjectKey {
                    key: KEY_TRACKS,
                    source: automerge_error(),
                },
                format!("Failed to write project key 'tracks': {automerge_text}"),
            ),
            (
                DocumentStoreError::MultipleRootDocuments {
                    shadowing: vec!["root_a".to_string(), "root_b".to_string()],
                },
                "Bundle carries more than one root document: root, root_a, root_b".to_string(),
            ),
            (
                DocumentStoreError::OnlyShadowingRootDocuments {
                    shadowing: vec!["root_a".to_string(), "root_b".to_string()],
                },
                "Bundle carries no root document, only ids shadowing it: root_a, root_b"
                    .to_string(),
            ),
            (
                DocumentStoreError::DocumentNotFound {
                    doc_id: "track_1".to_string(),
                },
                "Document not found: track_1".to_string(),
            ),
            (
                DocumentStoreError::ApplyChange(automerge_error()),
                format!("Failed to apply change: {automerge_text}"),
            ),
            (
                DocumentStoreError::Merge(automerge_error()),
                format!("Failed to merge: {automerge_text}"),
            ),
            (
                DocumentStoreError::LoadDocument {
                    doc_id: "track_1".to_string(),
                    source: automerge_error(),
                },
                format!("Failed to load document track_1: {automerge_text}"),
            ),
            (
                DocumentStoreError::MissingRootDocument,
                "Bundle missing root document".to_string(),
            ),
            (
                DocumentStoreError::MergeDocument {
                    doc_id: "track_1".to_string(),
                    source: automerge_error(),
                },
                format!("Failed to merge document track_1: {automerge_text}"),
            ),
            (
                DocumentStoreError::RootDocumentNotFound,
                "Root document not found".to_string(),
            ),
            (
                DocumentStoreError::SerializeRoot(json_error()),
                format!("Failed to serialize root doc: {json_text}"),
            ),
            (
                DocumentStoreError::SerializeDocument {
                    doc_id: "track_1".to_string(),
                    source: json_error(),
                },
                format!("Failed to serialize doc track_1: {json_text}"),
            ),
        ];

        for (error, message) in cases {
            assert_eq!(error.to_string(), message);
        }
    }
}
