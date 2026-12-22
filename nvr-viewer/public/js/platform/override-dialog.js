/**
 * Changing one organisation's override (spec §6.2, §6.5): on or off (or a limit), a reason, and an
 * optional end date. Before saving, the dialog says what else changes with it ("Turning this on also
 * turns on Saved views") and, when the switch can't come on here, why (a kill switch, a platform-only
 * feature, or the integrator's own plan). "Use the plan's value" removes the override.
 */
import { el } from '../dom.js';
import { uniqueId } from '../dialog-helpers.js';
import { confirmDialog } from '../ui-kit.js';
import { formDialog } from '../org/org-dialog.js';
import { alsoChanges, blockSentence, effectSentence, featureErrorMessage, firstBlock } from './feature-effects.js';
import { limitFields, reasonField, readReason, untilField } from './feature-fields.js';
import { saveWithConfirm } from './confirm-changes.js';

const BLOCKS = new Set(['killswitch', 'platformOnly', 'parent']);

/** A block on `key` in this org (from the entitlements table), or null. */
const blockIn = (rows) => (key) => {
  const source = rows.find((r) => r.key === key)?.effective?.source;
  return BLOCKS.has(source) ? source : null;
};

function onOffChoice(name, current) {
  const make = (value, label) => {
    const id = uniqueId('plat-choice');
    const input = el('input', { attrs: { type: 'radio', name, id, value } });
    input.value = value;
    input.checked = (value === 'on') === current;
    return { input, node: el('label', { className: 'check', attrs: { for: id } }, [input, el('span', { text: label })]) };
  };
  const on = make('on', 'On');
  const off = make('off', 'Off');
  return {
    node: el('fieldset', { className: 'org-checkset' }, [el('legend', { text: 'For this organisation' }), on.node, off.node]),
    value: () => on.input.checked,
    inputs: [on.input, off.input],
  };
}

/**
 * @param {{ api: object, org: object, feature: object, row: object, byKey: Map<string, object>, rows: object[] }} args
 * @returns {Promise<boolean>} true when something changed
 */
export async function editOverride({ api, org, feature, row, byKey, rows }) {
  const isOn = (k) => rows.find((r) => r.key === k)?.effective?.enabled === true;
  const reason = reasonField();
  const until = untilField();
  const clear = row.override ? el('button', { className: 'btn btn-sm btn-quiet', text: 'Use the plan\'s value instead', attrs: { type: 'button' } }) : null;
  const clearError = el('span', { className: 'auth-message error', attrs: { role: 'alert' } });
  let cleared = false;

  const fields = [];
  let body = null;
  let shown = () => [];
  if (feature.kind === 'limit') {
    const limit = limitFields(feature, row.override ? row.override.limit : row.plan?.limit ?? 0);
    fields.push(...limit.nodes);
    body = () => ({ limit: limit.value() });
  } else {
    const choice = onOffChoice(uniqueId('plat-onoff'), !isOn(feature.key));
    const note = el('p', { className: 'plat-effect', attrs: { role: 'status', 'aria-live': 'polite' } });
    const explain = () => {
      const on = choice.value();
      const block = on ? firstBlock(byKey, feature.key, blockIn(rows)) : null;
      note.textContent = block ? blockSentence(byKey, feature.key, block.blocker, block.blockedBy)
        : effectSentence(byKey, alsoChanges(byKey, isOn, feature.key, on), on) || 'Nothing else changes with it.';
      note.classList.toggle('is-blocked', Boolean(block));
      return block;
    };
    choice.inputs.forEach((i) => i.addEventListener('change', explain));
    explain();
    fields.push(choice.node, note);
    body = () => {
      if (explain()) throw new Error(note.textContent);
      return { on: choice.value() };
    };
    shown = () => alsoChanges(byKey, isOn, feature.key, choice.value());
  }
  fields.push(reason.node, until.node, clear, clear ? clearError : null);

  const dialogDone = formDialog({
    title: `${feature.name} for ${org.name}`,
    intro: row.override?.reason ? `Current override: ${row.override.reason}` : 'An override replaces the plan\'s value for this organisation only.',
    fields, submitLabel: 'Save override', busyText: 'Saving…',
    submit: async () => {
      const input = { ...body(), reason: readReason(reason), ...(until.value() ? { expiresAt: until.value() } : {}) };
      const send = (confirm) => api.setOverride(org.id, feature.key, { ...input, ...(confirm ? { confirm } : {}) });
      try {
        return await saveWithConfirm({ byKey, shown: shown(), send });
      } catch (err) {
        throw new Error(err.code ? featureErrorMessage(byKey, feature.key, err) : err.message, { cause: err });
      }
    },
  });
  clear?.addEventListener('click', async () => {
    const yes = await confirmDialog({ title: 'Use the plan\'s value', text: `${org.name} gets ${feature.name} as its plan has it.`, confirmLabel: 'Remove override' });
    if (!yes) return;
    try {
      await api.clearOverride(org.id, feature.key);
      cleared = true;
      clear.closest('dialog')?.close('');
    } catch (err) {
      clearError.textContent = err.message;
    }
  });
  const answer = await dialogDone;
  return Boolean(answer) || cleared;
}
