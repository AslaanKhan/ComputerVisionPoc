import { api } from './api.js';
import { settingsControls, settingsPatch } from './write-gate.js';
import { caps } from './caps.js';

const $ = (id) => document.getElementById(id);

/**
 * Wires the "Recorder settings" dialog (device name + time/NTP). Reads current values on open
 * and writes the changes on save. @returns {{ open: (nvr: object) => Promise<void> }}
 */
export function createSettingsDialog({ onSaved } = {}) {
  const dialog = $('settings-dialog');
  const result = $('settings-result');
  const saveBtn = $('settings-save');
  const f = {
    name: $('s-name'), ntpEnable: $('s-ntp-enable'), ntpAddr: $('s-ntp-addr'),
    ntpPort: $('s-ntp-port'), ntpPeriod: $('s-ntp-period'), tz: $('s-tz'),
  };
  let currentId = null;
  let controls = settingsControls(null);

  const show = (kind, text) => { result.hidden = !text; result.className = `test-result ${kind}`; result.textContent = text || ''; };
  const inputs = () => [...dialog.querySelectorAll('.form-grid input')];
  const setEnabled = (on) => { inputs().forEach((e) => { e.disabled = !on; }); saveBtn.disabled = !on; };
  const ntpInputs = () => [f.ntpEnable, f.ntpAddr, f.ntpPort, f.ntpPeriod];

  /** Turns off the parts this recorder cannot change from here yet, and says why next to them. */
  function applyAccess(access) {
    controls = settingsControls(access, { canWrite: caps.can('settings.write', { nvrId: currentId }) });
    f.name.disabled = !controls.name;
    ntpInputs().forEach((e) => { e.disabled = !controls.ntp; });
    saveBtn.disabled = !controls.save;
    f.name.title = controls.name ? '' : controls.note;
    ntpInputs().forEach((e) => { e.title = controls.ntp ? '' : controls.note; });
    if (controls.note) show('info', controls.note);
  }

  function populate(s) {
    f.name.value = s.deviceName || '';
    f.ntpEnable.checked = Boolean(s.ntp?.enable);
    f.ntpAddr.value = s.ntp?.address || '';
    f.ntpPort.value = s.ntp?.port ?? 123;
    f.ntpPeriod.value = s.ntp?.updatePeriod ?? 60;
    f.tz.textContent = s.ntp?.timeZoneDesc || '—';
  }

  async function open(nvr) {
    currentId = nvr.id;
    $('settings-title').textContent = `Settings — ${nvr.name}`;
    show(null, '');
    setEnabled(false);
    dialog.showModal();
    try {
      const settings = await api.getSettings(nvr.id);
      populate(settings);
      setEnabled(true);
      applyAccess(settings.writeAccess);
    } catch (err) {
      show('error', err.message);
    }
  }

  async function save() {
    const values = {
      deviceName: f.name.value.trim(),
      ntp: {
        enable: f.ntpEnable.checked,
        address: f.ntpAddr.value.trim(),
        port: Number(f.ntpPort.value),
        updatePeriod: Number(f.ntpPeriod.value),
      },
    };
    const patch = settingsPatch(values, controls);
    if (!controls.save) return;
    show('pending', 'Saving to the recorder…');
    saveBtn.disabled = true;
    try {
      await api.setSettings(currentId, patch);
      show('success', 'Saved.');
      onSaved?.(currentId);
      setTimeout(() => dialog.close(), 700);
    } catch (err) {
      show('error', err.message);
      saveBtn.disabled = !controls.save;
    }
  }

  saveBtn.addEventListener('click', save);
  $('settings-cancel').addEventListener('click', () => dialog.close());
  $('settings-close').addEventListener('click', () => dialog.close());

  return { open };
}
