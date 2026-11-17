async function handle(r) {
  const text = await r.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { error: text }; }
  if (!r.ok) throw new Error(body.error || `${r.status} ${r.statusText}`);
  return body;
}

export const api = {
  get: (url) => fetch(url).then(handle),
  post: (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then(handle),
  del: (url) => fetch(url, { method: 'DELETE' }).then(handle),
};

/** Follow a job over SSE. onUpdate(job) is called with a merged job object on every event. */
export function watchJob(id, onUpdate) {
  let job = { id, status: 'running', logs: [], phase: '', done: 0, total: 0, detail: '' };
  const es = new EventSource(`/api/jobs/${id}/events`);
  const push = () => onUpdate({ ...job });
  es.addEventListener('snapshot', (e) => { job = JSON.parse(e.data); push(); if (job.status !== 'running') es.close(); });
  es.addEventListener('progress', (e) => { Object.assign(job, JSON.parse(e.data)); push(); });
  es.addEventListener('log', (e) => { job.logs = [...job.logs, JSON.parse(e.data)]; push(); });
  es.addEventListener('done', (e) => { job = JSON.parse(e.data); push(); es.close(); });
  es.addEventListener('error', (e) => { if (e.data) { job = JSON.parse(e.data); push(); } es.close(); });
  return () => es.close();
}

/** Upload a File from the browser with progress (used by the drop zone). */
export function uploadFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/airlock/inbox/${encodeURIComponent(file.name)}`);
    xhr.upload.onprogress = (e) => onProgress && onProgress(e.loaded, e.total);
    xhr.onload = () => { try { const b = JSON.parse(xhr.responseText); xhr.status < 300 ? resolve(b) : reject(new Error(b.error || xhr.statusText)); } catch (e) { reject(e); } };
    xhr.onerror = () => reject(new Error('upload failed'));
    xhr.send(file);
  });
}
