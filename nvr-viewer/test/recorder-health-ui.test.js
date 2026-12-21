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

test('CP Plus health shows disks, the recorder, the log, the record plan, user groups and remote access', () => {
  const restore = installFakeDom();
  try {
    const health = {
      vendor: 'cpplus',
      sections: {
        cameras: { available: true, data: [{ cameraNo: 1, name: 'Gate', online: false }] },
        disks: { available: true, data: [{ id: '/dev/sda', name: '/dev/sda · WD', status: 'Running', healthy: true, capacityBytes: 2000 * 1024 ** 3, freeBytes: 500 * 1024 ** 3 }] },
        system: { available: true, data: { name: 'Office NVR', model: 'CP-UNR-4K2041-V4', serialNumber: 'SN-1', firmware: '4.001', clock: '2026-12-21 21:45:11' } },
        recorderLog: { available: true, data: { events: [{ time: Date.UTC(2026, 11, 21, 11, 37) / 1000, label: 'Over Temperature', detail: 'Temperature: 80.00 °C' }] } },
        storage: { available: true, data: { overwrite: true, keepDays: null, diskSleep: true } },
        recordSchedules: { available: true, data: [{ cameraNo: 1, mode: 'By schedule', modes: ['Continuous', 'Motion'], loop: true }] },
        users: { available: true, data: [{ name: 'admin', memo: 'administrator group' }] },
        network: { available: false, reason: 'Not available on this recorder.' },
        remoteAccess: { available: true, data: { tcpPort: 25001, autoConnect: { enabled: true, servers: [{ address: '203.0.113.7', port: 7000 }], online: [{ address: '203.0.113.7', port: 7000, online: true }] },
          ddns: [{ protocol: 'CP Plus DDNS', enabled: false, host: '' }], email: { enabled: true, server: 'smtp.example', port: 587, security: 'TLS', receivers: 2 } } },
      },
    };
    const text = textOf(renderHealth(health, (n) => `Cam ${n}`));
    for (const want of [/Offline/, /2026-12-21 11:37/, /2000 GB/, /CP-UNR-4K2041-V4/, /By schedule/, /Continuous, Motion/, /Overwrites the oldest/,
      /administrator group/, /Not available on this recorder/, /203\.0\.113\.7:7000 connected/, /DDNS/, /smtp\.example:587 \(TLS\)/, /2 receivers/]) {
      assert.match(text, want);
    }
  } finally {
    restore();
  }
});
