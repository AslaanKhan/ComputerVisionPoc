import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_NETWORKS, isNetwork, networkOf } from '../public/js/share/cidr.js';
import { ipListProblem } from '../public/js/share/share-model.js';
import { ipInList, networkOf as serverNetworkOf } from '../src/policy/cidr.js';
import { MAX_IP_RANGES, cidrList, isCidr } from '../src/tenancy/validate.js';

const GOOD = ['10.0.0.1', '203.0.113.0/24', '0.0.0.0/0', '255.255.255.255/32', '2001:db8::/32', '::1', '::', 'fe80::/64',
  '2001:db8:0:0:0:0:0:1', '::ffff:192.0.2.1', '::ffff:192.0.2.0/120', '1::'];
const BAD = ['office', '', '10.0.0', '10.0.0.256', '010.0.0.1', '10.0.0.1/33', '10.0.0.1/', '10.0.0.1/24/1', '10.0.0.1/024',
  '2001:db8::/129', '1:2:3:4:5:6:7:8:9', '1::2::3', 'gggg::1', '::ffff:999.0.0.1', '12345::1', ' 10.0.0.1'];

/** What the server matches with: a range that never matches anything it parses is no range at all. */
const serverParses = (entry) => {
  const probe = entry.includes(':') ? ['::', '::1', '2001:db8::1', 'fe80::1', '::ffff:192.0.2.1', '1::', '2001:db8::1'] : ['10.0.0.1', '203.0.113.9', '255.255.255.255', '0.0.0.0'];
  return isCidr(entry) && probe.some((ip) => ipInList(ip, [entry]));
};

test('the browser takes exactly the addresses and networks the server does', () => {
  for (const entry of GOOD) {
    assert.equal(isNetwork(entry), true, entry);
    assert.equal(isCidr(entry), true, `server validate: ${entry}`);
    assert.equal(serverParses(entry), true, `server match: ${entry}`);
  }
  for (const entry of BAD) {
    assert.equal(isNetwork(entry), false, entry);
    assert.equal(isCidr(entry.trim()) && entry === entry.trim() && serverParses(entry), false, `server: ${entry}`);
  }
  assert.equal(MAX_NETWORKS, MAX_IP_RANGES);
});

const HOST_BITS = [['192.168.1.5/24', '192.168.1.0/24'], ['10.1.2.3/8', '10.0.0.0/8'], ['fe80::1/64', 'fe80::/64'],
  ['2001:db8::1/32', '2001:db8::/32'], ['::ffff:192.0.2.1/120', '::ffff:192.0.2.0/120']];

test('a network with host bits set: refused by both, which say the network that was meant', () => {
  for (const [entry, network] of HOST_BITS) {
    assert.equal(networkOf(entry), network, `browser: ${entry}`);
    assert.equal(serverNetworkOf(entry), network, `server: ${entry}`);
    const refused = cidrList.safeParse([entry]);
    assert.equal(refused.success, false, entry);
    assert.deepEqual(refused.error.issues.map((i) => [i.path, i.message]), [[[0], `Use the network address, for example ${network}.`]]);
  }
  for (const entry of GOOD) {
    assert.equal(networkOf(entry), null, entry);
    assert.equal(serverNetworkOf(entry), null, entry);
  }
  assert.equal(cidrList.safeParse(GOOD).success, true);
  assert.match(ipListProblem(['10.0.0.1', '192.168.1.5/24']), /"192\.168\.1\.5\/24" is not a network address\. Use the network address, for example 192\.168\.1\.0\/24\./);
});

test('a list: the first bad entry, or too many', () => {
  assert.match(ipListProblem(['10.0.0.1', '010.0.0.1']), /"010\.0\.0\.1" is not an address/);
  assert.match(ipListProblem(Array.from({ length: MAX_NETWORKS + 1 }, (_, i) => `10.0.0.${i}`)), /at most 32/);
  assert.equal(ipListProblem(['10.0.0.1', '2001:db8::/32']), null);
});
