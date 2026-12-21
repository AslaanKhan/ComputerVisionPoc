// The read-only "Health and settings" window (public/js/recorder-health.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './helpers/fake-dom.js';
import { renderCameraSettings, renderHealth, sectionBlock, uptimeText } from '../public/js/recorder-health.js';

/** All text under a fake element. */
const textOf = (node) => [node.textContent, ...(node.children ?? []).map(textOf)].join(' ');

test('uptime reads plainly', () => {
  assert.equal(uptimeText(90061), '1 d 1 h');
  assert.equal(uptimeText(3900), '1 h 5 min');
  assert.equal(uptimeText(null), '');
});

test('a part the recorder does not offer says why instead of showing nothing', () => {
  const restore = installFakeDom();
  try {
    const block = sectionBlock('Disks', { available: false, reason: 'Not available on this recorder.' }, () => { throw new Error('not rendered'); });
    assert.match(textOf(block), /Not available on this recorder\./);
    assert.match(textOf(sectionBlock('X', undefined, () => null)), /Not available/);
  } finally {
    restore();
  }
});

test('Hikvision health shows recording per camera by name, disks and the recorder', () => {
  const restore = installFakeDom();
  try {
    const health = {
      vendor: 'hikvision',
      sections: {
        recording: { available: true, data: { channels: [{ cameraNo: 1, recording: false, online: true }] } },
        disks: { available: true, data: [{ id: '1', name: 'hdd1', status: 'error', healthy: false, capacityBytes: 4 * 1024 ** 4, freeBytes: null }] },
        system: { available: true, data: { cpuPercent: 23, memoryUsedMb: 512, uptimeSecs: 3600, temperatures: [{ name: 'deviceTemperature', celsius: 48 }] } },
        recordSchedules: { available: true, data: [{ cameraNo: 1, enabled: true, modes: ['Continuous'], loop: true }] },
        users: { available: true, data: [{ id: '1', name: 'admin', level: 'Administrator' }] },
        network: { available: false, reason: 'Not available on this recorder.' },
      },
    };
    const text = textOf(renderHealth(health, (n) => `Gate ${n}`));
    assert.match(text, /Gate 1/);
    assert.match(text, /Not recording/);
    assert.match(text, /error \(needs attention\)/);
    assert.match(text, /48 °C/);
    assert.match(text, /Administrator/);
  } finally {
    restore();
  }
});

test('CP Plus health shows camera states and the log; settings wait for the capture', () => {
  const restore = installFakeDom();
  try {
    const later = { available: false, reason: 'Coming after the KVMS capture.' };
    const health = {
      vendor: 'cpplus',
      sections: {
        cameras: { available: true, data: [{ cameraNo: 1, name: 'Gate', online: false }] },
        recorderLog: { available: true, data: { events: [{ time: Date.UTC(2026, 11, 21, 11, 37) / 1000, label: 'Over Temperature', detail: 'Temperature: 80.00 °C' }] } },
        disks: later, recordSchedules: later,
      },
    };
    const text = textOf(renderHealth(health, String));
    assert.match(text, /Offline/);
    assert.match(text, /2026-12-21 11:37/);
    assert.match(text, /Coming after the KVMS capture/);
    assert.match(textOf(renderCameraSettings({ message: 'Coming after the KVMS capture.', sections: {} })), /KVMS/);
  } finally {
    restore();
  }
});
