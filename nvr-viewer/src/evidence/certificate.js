// The export certificate of an evidence pack: what was exported, from which recorder and camera,
// the time asked for and the time the video really holds, the SHA-256 of every file, and who
// exported it and when. Written as JSON (for machines) and as a page a person can read or print.
// Only fields picked here by name go in: never a login, password, key or token.

export const CERTIFICATE_VERSION = 1;
const PRODUCT = 'NVR Viewer';
const BRANDS = Object.freeze({ hikvision: 'Hikvision', cpplus: 'CP Plus', dahua: 'Dahua', auto: 'Not known' });

/**
 * What the certificate says about a recorder, from its saved record. Picks a few fields by name.
 * @param {{ id?: string, name?: string, vendor?: string, host?: string, registrationId?: string }|null} nvr
 * @param {string} [fallbackName]  the name noted when the video was saved, if the recorder is gone
 */
export function recorderFacts(nvr, fallbackName = '') {
  const remote = Boolean(nvr?.registrationId) && !nvr?.host;
  const connection = !nvr ? 'Not known (the recorder is no longer in this app)'
    : remote ? (nvr.vendor === 'cpplus' ? 'Over the internet (Auto Connect)' : 'Over the internet (ISUP)') : 'On the local network';
  return Object.freeze({
    appId: nvr?.id ?? null,
    name: String(nvr?.name || fallbackName || 'Not known'),
    brand: BRANDS[nvr?.vendor] ?? 'Not known',
    connection,
    recorderId: remote ? String(nvr.registrationId) : null,
  });
}

const pad = (n) => String(n).padStart(2, '0');

/** "2026-12-22 15:30:00 +05:30" on this server's clock. @param {Date} date */
export function localTimeText(date) {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

const timeZoneName = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { return null; }
};

/**
 * @typedef {{ name: string, role: 'original'|'watermarked', size: number, sha256: string }} CertFile
 * @typedef {{ packId: string, appVersion: string, exportedAt: Date, exportedBy: string, exportedByVerified?: boolean,
 *   recorder: ReturnType<typeof recorderFacts>, camera: { number: number, name: string },
 *   requested: { start: string|null, end: string|null }, contained: { start: string|null, end: string|null, durationSecs: number|null,
 *     complete?: boolean|null, approximate?: boolean|null, earlierSecs?: number },
 *   files: CertFile[], watermark: { applied: boolean, lines: string[] } }} CertInput
 */

/** What the certificate says about how the contained range was found. */
function containedNote(contained) {
  const how = contained.approximate === false
    ? `The video starts with its first picture, recorded at the start given here${contained.earlierSecs
      ? ` (${contained.earlierSecs} s before the requested start: a video starts on a whole picture, the one at or just before the moment asked for)` : ''}. Its length is measured from the file.`
    : 'The start is approximate: the recording time of the video\'s first picture was not noted, so the range is counted from the requested start and the length measured from the file. The video may start a few seconds before the requested start.';
  const part = contained.complete === false ? ' The recorder sent only part of the time asked for: the video ends at the time given here.' : '';
  return `${how}${part}`;
}

/** @param {CertInput} input @returns {object} the certificate, frozen */
export function buildCertificate(input) {
  const { exportedAt } = input;
  return Object.freeze({
    certificateVersion: CERTIFICATE_VERSION,
    title: 'Video export certificate',
    product: PRODUCT,
    appVersion: input.appVersion,
    packId: input.packId,
    exportedAt: Object.freeze({ utc: exportedAt.toISOString(), local: localTimeText(exportedAt), timeZone: timeZoneName() }),
    exportedBy: input.exportedBy || null,
    exportedByNote: input.exportedByVerified === true
      ? 'The signed-in account that made the export, as this app recorded it at the time.'
      : 'Typed by the person who made the export. Sign-in was off on this server, so it is not verified.',
    recorder: input.recorder,
    camera: Object.freeze({ number: input.camera.number, name: input.camera.name || null }),
    clock: "Recording times are the recorder's own clock, as its screen shows them (no time zone is applied).",
    requested: Object.freeze({ ...input.requested }),
    contained: Object.freeze({
      ...input.contained,
      note: containedNote(input.contained),
    }),
    method: 'The original file is the recording as the recorder sent it, copied without re-encoding the picture (sound converted to AAC where present).',
    watermark: Object.freeze({
      applied: input.watermark.applied,
      lines: Object.freeze([...input.watermark.lines]),
      note: input.watermark.applied
        ? 'The watermarked copy was re-encoded (H.264) to draw the text on the picture. The original file is included unchanged.'
        : 'No watermark was added.',
    }),
    files: Object.freeze(input.files.map((f) => Object.freeze({ name: f.name, role: f.role, bytes: f.size, sha256: f.sha256 }))),
    checking: 'To check a file, compute its SHA-256 (for example "sha256sum <file>" or "certutil -hashfile <file> SHA256") and compare it with the value here.',
  });
}

/** The certificate as JSON text. @param {object} cert */
export const certificateJson = (cert) => `${JSON.stringify(cert, null, 2)}\n`;

const ESCAPES = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' });
/** @param {unknown} value */
export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

const row = (label, value) => `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(value ?? 'Not known')}</td></tr>`;
const range = (r) => (r.start ? `${r.start.replace('T', ' ')} to ${r.end ? r.end.replace('T', ' ') : 'not known'}` : 'Not known');
/** The contained range, marked "About" when it is counted from the request rather than measured. */
const containedText = (r) => (r.start && r.approximate !== false ? `About ${range(r)} (approximate)` : range(r));
const fileRow = (f) => `<tr><td>${escapeHtml(f.name)}</td><td>${escapeHtml(f.role)}</td><td>${escapeHtml(f.bytes)}</td><td class="hash">${escapeHtml(f.sha256)}</td></tr>`;

/** A readable, printable page of the certificate (no scripts, every value escaped). @param {object} cert */
export function certificateHtml(cert) {
  const length = cert.contained.durationSecs === null ? 'Not known' : `${cert.contained.durationSecs} seconds`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(cert.title)}</title>
<style>body{font:14px/1.5 system-ui,sans-serif;color:#1d1e20;max-width:900px;margin:24px auto;padding:0 16px}
h1{font-size:22px}h2{font-size:16px;margin-top:24px}table{border-collapse:collapse;width:100%}
th,td{border:1px solid #c4c6c0;padding:6px 8px;text-align:left;vertical-align:top}th{width:32%;background:#f3f3f0}
.hash{font-family:ui-monospace,monospace;word-break:break-all}.note{color:#4d5055}</style></head>
<body><h1>${escapeHtml(cert.title)}</h1>
<p class="note">${escapeHtml(cert.product)} ${escapeHtml(cert.appVersion)} · pack ${escapeHtml(cert.packId)}</p>
<h2>Export</h2><table>
${row('Exported at (UTC)', cert.exportedAt.utc)}
${row('Exported at (server local time)', `${cert.exportedAt.local}${cert.exportedAt.timeZone ? ` (${cert.exportedAt.timeZone})` : ''}`)}
${row('Exported by', cert.exportedBy ?? 'Not given')}
</table><p class="note">${escapeHtml(cert.exportedByNote)}</p>
<h2>Source</h2><table>
${row('Recorder', cert.recorder.name)}
${row('Brand', cert.recorder.brand)}
${row('Connection', cert.recorder.connection)}
${cert.recorder.recorderId ? row('Recorder ID', cert.recorder.recorderId) : ''}
${row('Camera', `${cert.camera.number}${cert.camera.name ? ` (${cert.camera.name})` : ''}`)}
</table>
<h2>Time</h2><table>
${row('Requested', range(cert.requested))}
${row('Contained in the video', containedText(cert.contained))}
${row('Length of the video', length)}
${row('All of the requested time', cert.contained.complete === null || cert.contained.complete === undefined ? 'Not known' : cert.contained.complete ? 'Yes' : 'No, only part of it')}
</table><p class="note">${escapeHtml(cert.clock)} ${escapeHtml(cert.contained.note)}</p>
<h2>Files and SHA-256</h2><table><tr><th>File</th><th>Kind</th><th>Bytes</th><th>SHA-256</th></tr>
${cert.files.map(fileRow).join('\n')}
</table><p class="note">${escapeHtml(cert.method)} ${escapeHtml(cert.watermark.note)}</p>
<p class="note">${escapeHtml(cert.checking)}</p>
</body></html>
`;
}

/**
 * A "SHA256SUMS" list ("<hash>  <name>" per line), the form sha256sum -c reads.
 * @param {{ name: string, sha256: string }[]} files
 */
export const checksumsText = (files) => files.map((f) => `${f.sha256}  ${f.name}\n`).join('');
