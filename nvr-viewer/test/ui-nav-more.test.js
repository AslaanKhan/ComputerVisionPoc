// The section bar on phones: Home, Live and Recordings stay in it, the rest is in the "More" sheet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SMALL_SCREEN, leavesSheet } from '../public/js/nav-more.js';

const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/css/shell.css', import.meta.url), 'utf8');
const entry = (popup) => ({ getAttribute: (name) => (name === 'aria-haspopup' ? popup : null) });

test('the bar holds the three daily pages; settings, help and the rest are in the sheet', () => {
  const nav = page.slice(page.indexOf('<nav class="app-nav"'), page.indexOf('</nav>'));
  const [bar, sheet] = nav.split('id="nav-sheet"');
  assert.deepEqual([...bar.matchAll(/data-nav="(\w+)"/g)].map((m) => m[1]), ['home', 'live', 'recordings']);
  assert.match(sheet, /data-nav="settings"/);
  assert.match(sheet, /id="diagnostics-btn"/);
  assert.match(sheet, /app-nav-end/, 'Platform and Account add themselves to this list');
  assert.match(nav, /id="nav-more-btn"[^>]*aria-controls="nav-sheet"[^>]*aria-expanded="false"/);
});

test('the script and the stylesheet agree on what a small screen is', () => {
  assert.ok(css.includes(`@media ${SMALL_SCREEN} {`));
});

test('choosing a page closes the sheet; an entry with its own menu keeps it open', () => {
  assert.equal(leavesSheet(entry(null)), true);
  assert.equal(leavesSheet(entry('dialog')), true, 'Status & help opens beside the page');
  assert.equal(leavesSheet(entry('menu')), false, 'the organisation and the account open a menu');
  assert.equal(leavesSheet(null), false, 'a tap between the entries');
});
