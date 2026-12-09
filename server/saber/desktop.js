// The Windows side of "shoot on the phone, share to Kaleido": finding Quick Share for Windows (Google's app that
// receives files from an Android phone's share sheet), telling you when an edit is ready (a Windows notification
// that opens Kaleido when clicked), starting Kaleido when you sign in (so it is always listening), and showing a
// finished file in Explorer (from where "Send with Quick Share" sends it back to the phone).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ROOT, loadConfig } from '../config.js';

const win = process.platform === 'win32';
const ps = (script) => new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, timeout: 20000 }, (e, out, err) => resolve({ ok: !e, out: String(out || '').trim(), err: String(err || e?.message || '').trim() })));
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;     // a PowerShell single-quoted string

export const QUICK_SHARE_URL = 'https://www.android.com/better-together/quick-share-app/';
export const downloadsDir = () => path.join(os.homedir(), 'Downloads');

// ---- LocalSend: free, open-source AirDrop-style sharing between iPhone / Mac / Android / Windows on the same Wi-Fi.
// It saves to Downloads unless its settings say otherwise (a Flutter preferences file under %APPDATA%).
export const LOCALSEND_URL = 'https://localsend.org/download';
function localSendPrefs() {
  const roots = [process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean), found = [];
  for (const r of roots) {
    let top = []; try { top = fs.readdirSync(r); } catch { continue; }
    for (const a of top.filter((n) => /localsend/i.test(n))) {
      const base = path.join(r, a);
      for (const sub of ['', ...(() => { try { return fs.readdirSync(base); } catch { return []; } })()]) {
        const f = path.join(base, sub, 'shared_preferences.json');
        if (fs.existsSync(f)) found.push(f);
      }
    }
  }
  return found;
}
/** { installed, dir }: where LocalSend saves what it receives (Downloads unless changed in its settings). */
export function localSend() {
  const prefs = localSendPrefs();
  let dir = '';
  for (const f of prefs) {
    try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); const k = Object.keys(j).find((x) => /destination/i.test(x)); if (k && typeof j[k] === 'string' && j[k]) dir = j[k]; } catch { /* unreadable: use the default */ }
  }
  const pf = [process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')].filter(Boolean);
  const installed = prefs.length > 0 || pf.some((p) => fs.existsSync(path.join(p, 'LocalSend')));
  return { installed, dir: dir || downloadsDir() };
}

let qsCache = null;
/** { installed, name, where } for Quick Share for Windows (formerly Nearby Share Beta). Cached for a minute. */
export async function quickShare() {
  if (!win) return { installed: false };
  if (qsCache && Date.now() - qsCache.at < 60000) return qsCache.value;
  const r = await ps(`$k='HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'; Get-ItemProperty $k -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'Quick Share|Nearby Share' } | Select-Object -First 1 DisplayName, InstallLocation | ConvertTo-Json -Compress`);
  let value = { installed: false };
  try { const j = r.out ? JSON.parse(r.out) : null; if (j) value = { installed: true, name: j.DisplayName, where: j.InstallLocation || '' }; } catch { /* not installed */ }
  if (!value.installed) {
    for (const p of [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'NearbyShare'), path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'QuickShare')]) if (fs.existsSync(p)) { value = { installed: true, name: 'Quick Share', where: p }; break; }
  }
  // Samsung's Quick Share (Microsoft Store) shares the name but only runs on Galaxy Book laptops: say so, it is easy to get by mistake
  if (!value.installed) { const sm = await ps("(Get-AppxPackage -Name '*SamsungQuickShare*' | Select-Object -First 1).Name"); if (sm.out) value.samsung = true; }
  qsCache = { at: Date.now(), value };
  return value;
}

/** A Windows notification; clicking it opens `url` in the browser. Best effort: never throws. */
export async function notify(title, body, url) {
  if (!win) return false;
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const xml = `<toast activationType="protocol" launch="${esc(url)}"><visual><binding template="ToastGeneric"><text>${esc(title)}</text><text>${esc(body)}</text></binding></visual><actions><action content="Open Kaleido" activationType="protocol" arguments="${esc(url)}"/></actions></toast>`;
  // PowerShell's own app id is registered on every Windows install, so the toast shows without installing anything
  const r = await ps(`[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null; $x = New-Object Windows.Data.Xml.Dom.XmlDocument; $x.LoadXml(${q(xml)}); [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))`);
  return r.ok;
}

// ---- start with Windows: a shortcut in the Startup folder that runs Kaleido's server in a minimised window
const startupLink = () => path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'Kaleido.lnk');
export function startsWithWindows() { return win && fs.existsSync(startupLink()); }
export async function setStartWithWindows(on) {
  if (!win) throw new Error('only on Windows');
  if (!on) { fs.rmSync(startupLink(), { force: true }); return false; }
  fs.mkdirSync(path.dirname(startupLink()), { recursive: true });
  const r = await ps(`$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${q(startupLink())}); $s.TargetPath = ${q(process.execPath)}; $s.Arguments = ${q(`"${path.join(ROOT, 'server', 'index.js')}"`)}; $s.WorkingDirectory = ${q(ROOT)}; $s.WindowStyle = 7; $s.Description = 'Kaleido (starts minimised; close its window to stop it)'; $s.Save()`);
  if (!r.ok) throw new Error(r.err || 'could not make the shortcut');
  return true;
}

/** Opens Explorer with the file selected. */
export function reveal(file) {
  if (!win || !fs.existsSync(file)) return false;
  execFile('explorer.exe', [`/select,${path.resolve(file)}`], { windowsHide: false }, () => {});
  return true;
}

export const kaleidoUrl = (hash = '#/saber?tab=auto') => `http://localhost:${Number(process.env.PORT) || loadConfig().port || 4848}/${hash}`;
