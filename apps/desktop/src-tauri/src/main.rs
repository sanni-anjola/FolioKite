#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use foliokite_core::Profile;
use foliokite_core::rotation::Rotation;
use foliokite_engines::document::{
    Document,
    optimize::{Analysis, Prepared, Task},
};
use foliokite_engines::document::{
    organize::{self, Batch, Inputs, Page},
    photo::Layout,
};
use serde::Serialize;
mod check;
mod ocr;
mod pages;

use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, State,
    ipc::{Channel, Response},
};
use tauri_plugin_dialog::DialogExt;

type Result<T> = std::result::Result<T, String>;
type Flag = Arc<AtomicBool>;

#[derive(Default)]
struct Session {
    next: AtomicU64,
    dirty: AtomicBool,
    pdf: Mutex<Option<(u64, Arc<Document>)>>,
    result: Mutex<Option<(u64, Arc<Prepared>)>>,
    extras: Mutex<Inputs>,
    ocr: Mutex<Option<Arc<Mutex<ocr::Active>>>>,
    images: Mutex<Option<Batch>>,
    dropped: Mutex<Vec<PathBuf>>,
    job: Mutex<Option<Flag>>,
    preview: Mutex<Option<Flag>>,
}

impl Session {
    fn get(&self, id: u64) -> Result<Arc<Document>> {
        self.pdf
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(k, _)| *k == id)
            .map(|(_, d)| d.clone())
            .ok_or_else(|| "This document has closed.".into())
    }
    fn prepared(&self, id: u64) -> Result<Arc<Prepared>> {
        self.result
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(k, _)| *k == id)
            .map(|(_, r)| r.clone())
            .ok_or_else(|| "This result has closed.".into())
    }
    fn begin(&self) -> Result<Flag> {
        let mut job = self.job.lock().unwrap();
        if job.is_some() {
            return Err("Another job is running.".into());
        }
        let cancel = Flag::default();
        *job = Some(cancel.clone());
        Ok(cancel)
    }
}

/// Where the bundled engines live. Tauri returns a \\?\ path on Windows, and
/// the engines would read its question mark as a wildcard in arguments.
fn engines(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().resource_dir().ok()?;
    Some(dunce::simplified(&dir).join("engine"))
}

fn engine(app: &AppHandle) -> Result<PathBuf> {
    let dir = engines(app).ok_or("Cannot find app resources.")?;
    let name = if cfg!(windows) { "qpdf.exe" } else { "qpdf" };
    let mut candidates = Vec::new();
    candidates.push(dir.join(name));
    #[cfg(all(target_os = "macos", debug_assertions))]
    candidates.extend([
        "/opt/homebrew/bin/qpdf".into(),
        "/usr/local/bin/qpdf".into(),
    ]);
    #[cfg(target_os = "linux")]
    candidates.push("/usr/bin/qpdf".into());
    #[cfg(all(windows, debug_assertions))]
    if let Some(programs) = std::env::var_os("ProgramFiles") {
        candidates.push(PathBuf::from(programs).join("qpdf/bin/qpdf.exe"));
    }
    candidates.into_iter().find(|p| p.is_file()).ok_or_else(|| {
        "The PDF engine is missing. Reinstall FolioKite and check the installation.".into()
    })
}

#[tauri::command]
async fn page(session: State<'_, Session>, id: u64, number: u32) -> Result<Response> {
    let doc = session
        .get(id)
        .or_else(|e| session.extras.lock().unwrap().get(&id).cloned().ok_or(e));
    let result = if doc.is_err() {
        Some(session.prepared(id)?)
    } else {
        None
    };
    let cancel = Flag::default();
    if let Some(prev) = session.preview.lock().unwrap().replace(cancel.clone()) {
        prev.store(true, Ordering::Relaxed);
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || match result {
        Some(output) => output.pdf.preview(number, &cancel),
        None => doc?.preview(number, &cancel),
    })
    .await
    .map_err(|_| "Preview unavailable.")??;
    Ok(Response::new(bytes))
}

#[tauri::command]
fn close_pdf(session: State<Session>, id: u64) {
    let mut active = session.pdf.lock().unwrap();
    if active.as_ref().is_some_and(|(key, _)| *key == id) {
        active.take();
        session.extras.lock().unwrap().clear();
        session.result.lock().unwrap().take();
        session.dirty.store(false, Ordering::Relaxed);
        if let Some(flag) = session.preview.lock().unwrap().take() {
            flag.store(true, Ordering::Relaxed);
        }
    }
}

#[tauri::command]
fn set_dirty(session: State<Session>, id: u64, dirty: bool) {
    if session.get(id).is_ok() {
        session.dirty.store(dirty, Ordering::Relaxed);
    }
}

#[tauri::command]
fn cancel_job(session: State<Session>) {
    if let Some(job) = session.job.lock().unwrap().as_ref() {
        job.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
async fn analyze_pdf(session: State<'_, Session>, id: u64) -> Result<Analysis> {
    let doc = session.get(id)?;
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || doc.analyze(&cancel)).await;
    session.job.lock().unwrap().take();
    result.map_err(|_| "Couldn’t analyze this PDF.")?
}

#[derive(Serialize)]
struct Output {
    id: u64,
    bytes: u64,
    profile: Option<Profile>,
    limit: Option<u64>,
}

#[tauri::command]
async fn prepare_pdf(
    session: State<'_, Session>,
    id: u64,
    plan: Rotation,
    task: Task,
    smaller_than: Option<u64>,
    progress: Channel<String>,
) -> Result<Output> {
    let doc = session.get(id)?;
    let previous = smaller_than
        .map(|key| session.prepared(key).map(|r| r.pdf.bytes))
        .transpose()?;
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        doc.prepare(task, &plan, &cancel, |s| {
            let _ = progress.send(s.into());
        })
    })
    .await;
    let mut job = session.job.lock().unwrap();
    let flag = job.take().unwrap();
    let r = result.map_err(|_| "Couldn’t process this PDF.")??;
    session.get(id)?;
    if flag.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    if previous.is_some_and(|bytes| r.pdf.bytes >= bytes) {
        return Err("This setting didn’t save more space. Kept your previous result.".into());
    }
    let id = session.next.fetch_add(1, Ordering::Relaxed);
    let info = Output {
        id,
        bytes: r.pdf.bytes,
        profile: r.profile,
        limit: r.limit,
    };
    *session.result.lock().unwrap() = Some((id, Arc::new(r)));
    Ok(info)
}

#[tauri::command]
fn discard_result(session: State<Session>, id: u64) {
    let mut result = session.result.lock().unwrap();
    if result.as_ref().is_some_and(|(key, _)| *key == id) {
        result.take();
    }
}

#[derive(Serialize)]
struct Saved {
    name: String,
    bytes: u64,
}

#[tauri::command]
async fn save_copy(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    plan: Rotation,
    result_id: Option<u64>,
    progress: Channel<String>,
) -> Result<Option<Saved>> {
    let doc = session.get(id)?;
    let prepared = result_id.map(|key| session.prepared(key)).transpose()?;
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Option<Saved>> {
        let base = doc
            .name
            .get(..doc.name.len().saturating_sub(4))
            .unwrap_or("PDF");
        let suffix = if prepared
            .as_ref()
            .is_some_and(|p| p.pdf.is_searchable_copy())
        {
            "searchable"
        } else {
            "copy"
        };
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("PDF", &["pdf"])
            .set_file_name(format!("{base}-{suffix}.pdf"))
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let mut dest = file.into_path().map_err(|_| "Choose a local folder.")?;
        if dest.extension().is_none() {
            dest.set_extension("pdf");
        }
        let bytes = if let Some(output) = prepared {
            let _ = progress.send("Saving checked copy".into());
            output.save(&doc, &dest, &cancel)?
        } else {
            doc.copy(&plan, &dest, &cancel, |s| {
                let _ = progress.send(s.to_string());
            })?
        };
        Ok(Some(Saved {
            name: dest
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            bytes,
        }))
    })
    .await;
    session.job.lock().unwrap().take();
    result.map_err(|_| "Couldn’t save this PDF.")?
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Session::default())
        .setup(|app| {
            let dir = app
                .path()
                .app_cache_dir()
                .ok()
                .and_then(|cache| foliokite_engines::document::workspace::start(&cache).ok());
            if std::env::args_os()
                .nth(1)
                .is_some_and(|s| s == "--check-install")
            {
                let report = check::check(app.handle());
                println!("{report:?}");
                drop(dir);
                std::process::exit(if report.passed() { 0 } else { 1 });
            }
            app.manage(Mutex::new(dir));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(drag) = event {
                let action = match drag {
                    DragDropEvent::Enter { .. } => "enter",
                    DragDropEvent::Leave => "leave",
                    DragDropEvent::Drop { paths, .. } => {
                        *window.state::<Session>().dropped.lock().unwrap() = paths.clone();
                        "drop"
                    }
                    _ => return,
                };
                let _ = window.emit("pdf-drag", action);
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let session = window.state::<Session>();
                if session.job.lock().unwrap().is_some() {
                    api.prevent_close();
                    let _ = window.emit("job-active", ());
                } else if session.dirty.load(Ordering::Relaxed) {
                    api.prevent_close();
                    let target = window.clone();
                    window
                        .dialog()
                        .message("Discard unsaved changes?")
                        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom(
                            "Discard".into(),
                            "Keep editing".into(),
                        ))
                        .show(move |discard| {
                            if discard && target.state::<Session>().job.lock().unwrap().is_none() {
                                let _ = target.destroy();
                            }
                        });
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            check::check_installation,
            ocr::ocr_begin,
            ocr::ocr_page,
            ocr::ocr_feed,
            ocr::ocr_finish,
            ocr::ocr_abort,
            ocr::ocr_words,
            analyze_pdf,
            prepare_pdf,
            discard_result,
            pages::open_pdf,
            pages::layout_images,
            pages::export_pages,
            pages::start_images,
            pages::image_page,
            pages::write_image,
            pages::finish_images,
            pages::release_added,
            page,
            close_pdf,
            cancel_job,
            save_copy,
            set_dirty
        ])
        .build(tauri::generate_context!())
        .expect("FolioKite could not start")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested {
                api, code: None, ..
            } = &event
            {
                let session = app.state::<Session>();
                if let Some(window) = app.get_webview_window("main")
                    && (session.job.lock().unwrap().is_some()
                        || session.dirty.load(Ordering::Relaxed))
                {
                    api.prevent_exit();
                    let _ = window.close();
                }
            }
            if matches!(event, tauri::RunEvent::Exit) {
                let session = app.state::<Session>();
                session.result.lock().unwrap().take();
                session.ocr.lock().unwrap().take();
                session.pdf.lock().unwrap().take();
                session.extras.lock().unwrap().clear();
                app.state::<Mutex<Option<foliokite_engines::document::workspace::SessionDir>>>()
                    .lock()
                    .unwrap()
                    .take();
            }
        });
}
