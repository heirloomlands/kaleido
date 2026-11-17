// Long-running work (unpacking, auditing) runs as a Job; the UI follows it over Server-Sent Events.
import crypto from 'node:crypto';

export const jobs = new Map();

export class Job {
  constructor(type, label) {
    this.id = crypto.randomBytes(5).toString('hex');
    this.type = type;
    this.label = label;
    this.status = 'running';
    this.started = new Date().toISOString();
    this.finished = null;
    this.phase = 'starting';
    this.done = 0;
    this.total = 0;
    this.detail = '';
    this.logs = [];
    this.result = null;
    this.error = null;
    this.listeners = new Set();
    this._lastEmit = 0;
  }

  toJSON() {
    const { id, type, label, status, started, finished, phase, done, total, detail, logs, result, error } = this;
    return { id, type, label, status, started, finished, phase, done, total, detail, logs: logs.slice(-200), result, error };
  }

  _send(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.listeners) res.write(payload);
  }

  log(msg) {
    const line = { t: Date.now(), msg };
    this.logs.push(line);
    this._send('log', line);
  }

  progress(phase, done, total, detail = '') {
    this.phase = phase; this.done = done; this.total = total; this.detail = detail;
    const now = Date.now();
    if (now - this._lastEmit < 100 && done < total) return;   // throttle the firehose
    this._lastEmit = now;
    this._send('progress', { phase, done, total, detail });
  }

  finish(result) {
    this.status = 'done'; this.result = result; this.finished = new Date().toISOString();
    this._send('done', this.toJSON());
    for (const res of this.listeners) res.end();
    this.listeners.clear();
  }

  fail(err) {
    this.status = 'failed'; this.error = String(err && err.stack ? err.message : err); this.finished = new Date().toISOString();
    this.log('✗ ' + this.error);
    this._send('error', this.toJSON());
    for (const res of this.listeners) res.end();
    this.listeners.clear();
  }
}

export function startJob(type, label, run) {
  const job = new Job(type, label);
  jobs.set(job.id, job);
  Promise.resolve().then(() => run(job)).then((r) => job.status === 'running' && job.finish(r)).catch((e) => job.fail(e));
  return job;
}

export function attachSse(req, res, job) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  res.write(`event: snapshot\ndata: ${JSON.stringify(job.toJSON())}\n\n`);
  if (job.status !== 'running') { res.end(); return; }
  job.listeners.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(ping); job.listeners.delete(res); });
}
