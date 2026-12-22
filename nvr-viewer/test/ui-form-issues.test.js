import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearIssues, fieldMatches, issuesOf, showIssues } from '../public/js/form-issues.js';
import { field } from '../public/js/auth/form-kit.js';
import { formDialog } from '../public/js/org/org-dialog.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';
import { FakeElement } from './helpers/fake-dom.js';

const refused = (issues) => Object.assign(new Error(issues[0].message), { code: 'VALIDATION', status: 400, details: { issues } });

test('issues are read from details.issues, or from the error a dialog wrapped', () => {
  const err = refused([{ path: ['name'], message: 'At most 100 characters.' }, { path: 'rules.0.cidr', message: 'Not an address.' }]);
  assert.deepEqual(issuesOf(err), [{ path: ['name'], message: 'At most 100 characters.' }, { path: ['rules', '0', 'cidr'], message: 'Not an address.' }]);
  assert.deepEqual(issuesOf(new Error('x', { cause: err })).length, 2);
  assert.deepEqual(issuesOf(new Error('x')), []);
  assert.equal(fieldMatches('confirm-slug', ['confirmSlug']), true);
  assert.equal(fieldMatches('support-reason', ['reason']), true);
  assert.equal(fieldMatches('name', ['displayName']), true);
  assert.equal(fieldMatches('new-password', ['password']), true);
  assert.equal(fieldMatches('email', ['password']), false);
  assert.equal(fieldMatches('cidr', ['rules', '2']), false, 'an index alone names no field');
});

test('each issue goes under its field, marked and described; the next try clears them', () => {
  const dom = installAuthDom();
  try {
    const form = new FakeElement('form');
    const name = field({ label: 'Name', name: 'role-name' });
    const about = field({ label: 'Description', name: 'role-description', hint: 'What it is for' });
    form.append(name.node, about.node);
    const left = showIssues(form, refused([{ path: ['name'], message: 'At most 100 characters.' }, { path: ['color'], message: 'Pick a colour.' }]));
    assert.deepEqual(left.map((i) => i.message), ['Pick a colour.'], 'no field for it: left for the message line');
    assert.equal(name.input.getAttribute('aria-invalid'), 'true');
    const issue = name.node.querySelector('.field-issue');
    assert.equal(issue.textContent, 'At most 100 characters.');
    assert.equal(name.input.getAttribute('aria-describedby'), issue.getAttribute('id'));
    assert.equal(about.input.getAttribute('aria-invalid'), null);
    clearIssues(form);
    assert.equal(form.querySelector('.field-issue'), null);
    assert.equal(name.input.getAttribute('aria-invalid'), null);
    assert.equal(name.input.getAttribute('aria-describedby'), null);
    showIssues(form, refused([{ path: ['description'], message: 'At most 300 characters.' }]));
    assert.match(about.input.getAttribute('aria-describedby'), /-hint field-issue-\d+$/, 'the hint stays described too');
  } finally {
    dom.restore();
  }
});

test('a dialog shows the server\'s field messages under the fields', async () => {
  const dom = installAuthDom();
  try {
    const name = field({ label: 'Name', name: 'group-name' });
    let tries = 0;
    const done = formDialog({
      title: 'New group', fields: [name.node], submitLabel: 'Save', busyText: 'Saving…',
      submit: async () => {
        tries += 1;
        if (tries === 1) throw new Error('Check the name.', { cause: refused([{ path: ['name'], message: 'At most 100 characters.' }]) });
        return 'ok';
      },
    });
    await settle();
    const dialog = dom.findAll('dialog').at(-1);
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.equal(dialog.querySelector('.field-issue').textContent, 'At most 100 characters.');
    assert.match(dom.texts(dialog), /Check the name\./);
    dialog.querySelector('form').dispatch('submit');
    assert.equal(await done, 'ok');
  } finally {
    dom.restore();
  }
});

test('refusalText: a refused save as one line, each issue led by what it is about', async () => {
  const { refusalText } = await import('../public/js/form-issues.js');
  const err = refused([{ path: 'views.0.name', message: 'Use at most 40 characters.' }, { path: '', message: 'Something else.' }]);
  err.message = "These views couldn't be saved.";
  const label = (path) => (path.at(-1) === 'name' ? 'View name' : null);
  assert.equal(refusalText(err, label), "These views couldn't be saved. View name: Use at most 40 characters. Something else.");
  assert.equal(refusalText(new Error('Offline.')), 'Offline.', 'no issues: the message alone');
});
