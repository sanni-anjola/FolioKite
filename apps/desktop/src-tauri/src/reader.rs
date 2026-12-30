use super::*;
use std::collections::VecDeque;
use std::path::Path;

#[derive(Default)]
pub(super) struct Inbox(Mutex<VecDeque<PathBuf>>);

impl Inbox {
    pub(super) fn push(&self, paths: impl IntoIterator<Item = PathBuf>) {
        let mut queue = self.0.lock().unwrap();
        for path in paths {
            if queue.len() >= 256 {
                break;
            }
            if path.is_absolute()
                && path
                    .extension()
                    .is_some_and(|s| s.eq_ignore_ascii_case("pdf"))
                && !queue.contains(&path)
            {
                queue.push_back(path);
            }
        }
    }
    pub(super) fn take(&self) -> Option<PathBuf> {
        self.0.lock().unwrap().pop_front()
    }
}

pub(super) fn arguments(
    args: impl IntoIterator<Item = impl AsRef<std::ffi::OsStr>>,
    cwd: &Path,
) -> Vec<PathBuf> {
    args.into_iter()
        .skip(1)
        .filter_map(|p| {
            let path = Path::new(p.as_ref());
            if let Some(value) = path.to_str().filter(|s| s.starts_with("file:")) {
                let url = tauri::Url::parse(value).ok()?;
                if url.has_host() {
                    return None;
                }
                return url.to_file_path().ok();
            }
            Some(cwd.join(path))
        })
        .collect()
}

pub(super) fn receive(app: &AppHandle, paths: Vec<PathBuf>) {
    app.state::<Session>().inbox.push(paths);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.emit("pdf-open", ());
    }
}

#[tauri::command]
pub(super) fn pending_pdfs(session: State<Session>, clear: bool) -> usize {
    let mut queue = session.inbox.0.lock().unwrap();
    if clear {
        queue.clear()
    }
    queue.len()
}

// The session issues a fresh ID for every open. Never resolve arbitrary paths
// supplied by the renderer. Verify the lease again before replying.
#[tauri::command]
pub(super) async fn read_range(
    session: State<'_, Session>,
    id: u64,
    offset: u64,
    length: u32,
) -> Result<Response> {
    let doc = session.file(id)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || doc.read_range(offset, length))
        .await
        .map_err(|_| "Read failed.")??;
    session.file(id)?;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub(super) async fn pdf_outline(session: State<'_, Session>, id: u64) -> Result<serde_json::Value> {
    let doc = session.file(id)?;
    let result = tauri::async_runtime::spawn_blocking(move || doc.outline())
        .await
        .map_err(|_| "Outline unavailable.")??;
    session.file(id)?;
    Ok(result)
}

#[tauri::command]
pub(super) async fn visit_link(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    url: String,
) -> Result<()> {
    session.get(id)?;
    let url = tauri::Url::parse(&url).map_err(|_| "Invalid link.")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || !url.has_host()
        || url.as_str().len() > 2048
    {
        return Err("Only web links can be opened.".into());
    }
    let approved = tauri::async_runtime::spawn_blocking(move || {
        let ok = app
            .dialog()
            .message(format!("Open this link in your browser?\n\n{url}"))
            .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom(
                "Open link".into(),
                "Cancel".into(),
            ))
            .blocking_show();
        ok.then_some(url)
    })
    .await
    .map_err(|_| "Couldn’t open this link.")?;
    if let Some(link) = approved {
        session.get(id)?;
        open::that_detached(link.as_str()).map_err(|_| "Couldn’t open the browser.")?;
    }
    Ok(())
}

#[tauri::command]
pub(super) fn print_reader(
    window: tauri::WebviewWindow,
    session: State<Session>,
    id: u64,
) -> Result<()> {
    session.get(id)?.printable()?;
    window
        .print()
        .map_err(|_| "Couldn’t open the print dialog.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn queue_preserves_order_and_filters() {
        let dir = std::env::current_dir().unwrap();
        let inbox = Inbox::default();
        let url = tauri::Url::from_file_path(dir.join("a b.PDF")).unwrap();
        assert_eq!(
            arguments(["app", url.as_str(), "file://remote/path.pdf"], &dir),
            vec![dir.join("a b.PDF")]
        );
        inbox.push(arguments(
            ["app", "a b.PDF", "no.txt", "a b.PDF", "報告.pdf"],
            &dir,
        ));
        assert_eq!(inbox.take(), Some(dir.join("a b.PDF")));
        assert_eq!(inbox.take(), Some(dir.join("報告.pdf")));
        assert_eq!(inbox.take(), None);
    }
}
