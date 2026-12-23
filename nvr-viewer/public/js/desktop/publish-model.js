// "Watch from anywhere": what the window says, worked out from what the recorder is connected to now.
// Pure, no page: { kind: 'isup'|'autoConnect', now, hikConnect, before, supported, address, port, serverId, isOurs, unfinished, canAdd }.

const at = (link) => (link?.address ? `${link.address}${link.port ? `:${link.port}` : ''}` : '');

/** One "what is connected now" line per connection. @returns {{ label: string, value: string }[]} */
export function nowLines({ kind, now, hikConnect }) {
  const state = now.connected === true ? ' (connected)' : now.connected === false ? ' (not connected)' : '';
  const lines = [{ label: kind === 'isup' ? 'Platform access (ISUP)' : 'Auto Connect', value: now.enabled ? `On, to ${at(now) || 'no address'}${state}` : 'Off' }];
  if (kind !== 'isup') return lines;
  const value = !hikConnect ? "This recorder doesn't say" : !hikConnect.enabled ? 'Off' : hikConnect.connected === false ? 'On, not connected' : 'On';
  return [...lines, { label: 'Hik-Connect', value }];
}

/** What pressing the button does, in order of what matters. @returns {string[]} */
export function changeLines({ kind, now, hikConnect, address, port }) {
  const target = `${address}, port ${port}`;
  const replaces = now.enabled && at(now) ? at(now) : '';
  const lines = kind === 'isup'
    ? [replaces ? `ISUP connects to our server (${target}). Its connection to ${replaces} stops.` : `ISUP is turned on and connects to our server (${target}).`,
      hikConnect?.enabled === false ? '' : 'Hik-Connect may stop on this recorder. This window checks it again afterwards.']
    : [replaces ? `Auto Connect goes to our server (${target}). This recorder keeps one connection, so ${replaces} is disconnected.` : `Auto Connect is turned on and goes to our server (${target}).`,
      "The recorder's user name and password are saved on our server, encrypted, so it can show the video."];
  // Recorders never show an ISUP key, so it cannot be kept.
  const keyLost = kind === 'isup' && replaces ? `The ISUP key for ${replaces} can't be read from the recorder. If you go back to it later, type that key on the recorder again: have it at hand before you go on.` : '';
  return [...lines, keyLost, 'The settings from before are kept on this PC first. You can put them back here at any time.'].filter(Boolean);
}

/** Why it can't be done now, or ''. */
export function blockedReason({ supported, port, canAdd, serverId, isOurs }) {
  if (serverId) return 'This recorder is on our server already. It was connected in another way, so there is nothing to put back here.';
  if (isOurs) return 'This recorder is already set to connect to our server. Ask an admin to add it there.';
  if (!supported) return "This recorder's connection settings can't be changed from here. Set them on the recorder's own page: choose Add, then “At another site” for the steps.";
  if (!port) return "Our server doesn't take connections from this kind of recorder yet. Ask your installer.";
  if (!canAdd) return "Your role on our server doesn't let you add recorders. Ask an admin.";
  return '';
}

/** What to say about Hik-Connect once the recorder is connected. @param {object|null} before @param {object|null} after */
export function hikConnectAfter(before, after) {
  if (!before?.enabled) return '';
  if (!after) return "The recorder doesn't say whether Hik-Connect still works. Check it on your phone.";
  if (!after.enabled) return 'Hik-Connect is now off on this recorder. “Put it back” returns the earlier connection settings; if Hik-Connect stays off, turn it on again on the recorder.';
  return after.connected === false && before.connected !== false ? 'Hik-Connect is on but not connected now. Check it on your phone.' : 'Hik-Connect is still on.';
}

/** "A1:B2:C3:D4", the start of a certificate's fingerprint. */
export const shortFingerprint = (hex) => (String(hex).slice(0, 16).toUpperCase().match(/../g) ?? []).join(':');
