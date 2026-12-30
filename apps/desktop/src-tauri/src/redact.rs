//! Redaction turns pages into pictures. The webview draws them one at a time
//! and Rust paints the black boxes, builds the copy and checks it.
use super::*;
use foliokite_engines::document::redact::{Job, Redaction};
use tauri::ipc::{InvokeBody, Request};

const STOPPED: &str = "Redaction has stopped.";

pub(super) struct Active {
    doc: Arc<Document>,
    job: Job,
    pending: Option<u32>,
    cancel: Flag,
}

/// Returns the pages to draw, in order.
#[tauri::command]
pub(super) async fn redact_begin(
    session: State<'_, Session>,
    id: u64,
    plan: Rotation,
    redaction: Redaction,
) -> Result<Vec<u32>> {
    let doc = session.get(id)?;
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        doc.start_redaction(redaction, plan, &cancel)
            .map(|(job, pages)| {
                let active = Active {
                    doc,
                    job,
                    pending: None,
                    cancel,
                };
                (active, pages)
            })
    })
    .await
    .map_err(|_| "Couldn’t start redacting.".to_string())
    .and_then(|r| r);
    match result {
        Ok((active, pages)) => {
            *session.redaction.lock().unwrap() = Some(Arc::new(Mutex::new(active)));
            Ok(pages)
        }
        Err(e) => {
            session.job.lock().unwrap().take();
            Err(e)
        }
    }
}

fn active(session: &Session) -> Result<Arc<Mutex<Active>>> {
    session
        .redaction
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| STOPPED.into())
}

#[tauri::command]
pub(super) async fn redact_page(session: State<'_, Session>, number: u32) -> Result<Response> {
    let state = active(&session)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock().map_err(|_| STOPPED)?;
        let page = guard.job.page(&guard.doc, number, &guard.cancel)?;
        guard.pending = Some(number);
        Ok(Response::new(page))
    })
    .await
    .map_err(|_| "Couldn’t read this page.")?
}

#[tauri::command]
pub(super) async fn redact_feed(session: State<'_, Session>, request: Request<'_>) -> Result<()> {
    let state = active(&session)?;
    let InvokeBody::Raw(raw) = request.body() else {
        return Err("Expected a picture of the page.".into());
    };
    let bytes = raw.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock().map_err(|_| STOPPED)?;
        let Active {
            job,
            doc,
            pending,
            cancel,
        } = &mut *guard;
        let n = pending.take().ok_or("No page is waiting.")?;
        job.picture(doc, n, &bytes, cancel)
    })
    .await
    .map_err(|_| "Couldn’t redact this page.")?
}

#[tauri::command]
pub(super) async fn redact_finish(
    session: State<'_, Session>,
    id: u64,
    progress: Channel<String>,
) -> Result<Output> {
    let state = session.redaction.lock().unwrap().take().ok_or(STOPPED)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let Active {
            doc, job, cancel, ..
        } = Arc::try_unwrap(state)
            .map_err(|_| "Redaction is still busy.")?
            .into_inner()
            .map_err(|_| STOPPED)?;
        job.finish(&doc, &cancel, |s| {
            let _ = progress.send(s.into());
        })
    })
    .await;
    let cancel = session.job.lock().unwrap().take().ok_or(STOPPED)?;
    let prepared = result.map_err(|_| "Couldn’t finish redacting.")??;
    session.get(id)?;
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    let key = session.next.fetch_add(1, Ordering::Relaxed);
    let info = Output {
        id: key,
        bytes: prepared.pdf.bytes,
        profile: None,
        limit: None,
    };
    session.docs.set_result(id, key, Arc::new(prepared));
    Ok(info)
}

#[tauri::command]
pub(super) async fn redact_abort(session: State<'_, Session>) -> Result<()> {
    let state = session.redaction.lock().unwrap().take();
    if let Some(state) = state {
        if let Some(flag) = session.job.lock().unwrap().take() {
            flag.store(true, Ordering::Relaxed);
        }
        let _ = tauri::async_runtime::spawn_blocking(move || drop(state)).await;
    }
    Ok(())
}
