//! Everything people changed goes into one copy: first the marks, which become
//! part of the page, then the comments on top, then the turns.
use super::{marks::Mark, optimize::Prepared, review::Review, *};
use serde::Deserialize;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Changes {
    pub marks: Vec<Mark>,
    pub review: Option<Review>,
}
impl Changes {
    fn comments(&self) -> Option<&Review> {
        self.review.as_ref().filter(|r| !r.edits.is_empty())
    }
    pub fn is_empty(&self) -> bool {
        self.marks.is_empty() && self.comments().is_none()
    }
}

impl Document {
    pub fn changed_copy(
        &self,
        changes: &Changes,
        plan: &Rotation,
        dest: &Path,
        cancel: &AtomicBool,
        stage: impl Fn(&str),
    ) -> Result<u64> {
        let marks = &changes.marks;
        match changes.comments() {
            None if marks.is_empty() => self.copy(plan, dest, cancel, stage),
            None => self.mark_copy(marks, plan, dest, cancel, stage),
            Some(review) if marks.is_empty() => self.review_copy(review, plan, dest, cancel, stage),
            // Both passes number their new objects from the same place and
            // replace the same pages. The second one starts from the result of
            // the first. Only the last pass turns pages, or they'd turn twice.
            Some(review) => {
                let folder = workspace::directory().map_err(|_| WRITE_ERROR)?;
                let path = folder.path().join("marked.pdf");
                self.mark_copy(marks, &Rotation::default(), &path, cancel, &stage)?;
                Document::open(self.engine.clone(), path, cancel)?
                    .review_copy(review, plan, dest, cancel, stage)
            }
        }
    }

    /// The same, as a private file that other tools can work on.
    pub fn apply(
        &self,
        changes: &Changes,
        plan: &Rotation,
        cancel: &AtomicBool,
        stage: impl Fn(&str),
    ) -> Result<Prepared> {
        let folder = workspace::directory().map_err(|_| WRITE_ERROR)?;
        let path = folder.path().join("changed.pdf");
        self.changed_copy(changes, plan, &path, cancel, stage)?;
        Ok(Prepared {
            pdf: self.version(path, folder, cancel)?.into(),
            profile: None,
            limit: None,
        })
    }

    /// A finished file in a private folder that stands in for this document.
    /// Content that was removed stays removed in everything made from it.
    pub(super) fn version(
        &self,
        path: PathBuf,
        folder: tempfile::TempDir,
        _cancel: &AtomicBool,
    ) -> Result<Self> {
        let mut pdf =
            Self::from_verified(self.engine.clone(), path, self.pages, self.name.clone())?;
        pdf.redacted = self.redacted;
        pdf._workspace = Some(folder);
        Ok(pdf)
    }
}
