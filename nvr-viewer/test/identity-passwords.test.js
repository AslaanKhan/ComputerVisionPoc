// Password hashing and policy (spec §10.2): argon2id via node:crypto, PHC strings, the RFC 9106
// known-answer test, a concurrency limit, needsRehash, and the common-password list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hashPassword, verifyPassword, needsRehash, encodePhc, decodePhc, argon2Raw, createPasswordHasher,
  checkPasswordPolicy, isCommonPassword, HASH_PARAMS, PasswordHashBusyError, hashConcurrency,
} from '../src/identity/passwords.js';
import { createSemaphore } from '../src/identity/semaphore.js';

test('RFC 9106 §5.3 argon2id test vector (pins node:crypto behaviour across upgrades)', async () => {
  const tag = await argon2Raw({
    message: Buffer.alloc(32, 0x01), nonce: Buffer.alloc(16, 0x02), secret: Buffer.alloc(8, 0x03),
    associatedData: Buffer.alloc(12, 0x04), memory: 32, passes: 3, parallelism: 4, tagLength: 32,
  });
  assert.equal(tag.toString('hex'), '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659');
});

test('the parameters are the OWASP baseline of the spec', () => {
  assert.deepEqual({ ...HASH_PARAMS }, { memory: 19456, passes: 2, parallelism: 1, tagLength: 32, saltLength: 16 });
});

test('hash and verify: a PHC string with the parameters; only the right password matches', async () => {
  const phc = await hashPassword('correct horse battery staple');
  assert.match(phc, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
  assert.equal(await verifyPassword(phc, 'correct horse battery staple'), true);
  assert.equal(await verifyPassword(phc, 'correct horse battery stapler'), false);
  assert.notEqual(await hashPassword('correct horse battery staple'), phc, 'a fresh salt each time');
});

test('passwords are NFKC-normalised: composed and decomposed forms are the same password', async () => {
  const phc = await hashPassword('caf\u00e9 au lait, s\u2019il vous pla\u00eet');
  assert.equal(await verifyPassword(phc, 'cafe\u0301 au lait, s\u2019il vous pla\u0069\u0302t'), true);
});

test('verify is false, not an error, for a corrupt hash or an absurd password', async () => {
  assert.equal(await verifyPassword('not a hash', 'whatever password'), false);
  const phc = await hashPassword('a perfectly fine one');
  assert.equal(await verifyPassword(phc, 'x'.repeat(129)), false);
  await assert.rejects(hashPassword('x'.repeat(129)), RangeError);
  await assert.rejects(hashPassword(42), TypeError);
});

test('PHC encode/decode round trip; malformed or unsafe strings are refused', () => {
  const parts = { algorithm: 'argon2id', version: 19, memory: 19456, passes: 2, parallelism: 1,
    salt: Buffer.alloc(16, 7), hash: Buffer.alloc(32, 9) };
  const phc = encodePhc(parts);
  assert.equal(phc, '$argon2id$v=19$m=19456,t=2,p=1$BwcHBwcHBwcHBwcHBwcHBw$CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk');
  assert.deepEqual(decodePhc(phc), parts);
  for (const bad of [
    '', 'plain', '$argon2i$v=19$m=19456,t=2,p=1$BwcHBwcHBwcHBwcHBwcHBw$CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk',
    '$argon2id$v=16$m=19456,t=2,p=1$BwcHBwcHBwcHBwcHBwcHBw$CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk',
    '$argon2id$v=19$m=9999999,t=2,p=1$BwcHBwcHBwcHBwcHBwcHBw$CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk',
    '$argon2id$v=19$m=19456,t=99,p=1$BwcHBwcHBwcHBwcHBwcHBw$CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk',
    '$argon2id$v=19$m=19456,t=2,p=1$Bw$CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk',
    '$argon2id$v=19$m=19456,t=2,p=1$BwcHBwcHBwcHBwcHBwcHBw$CQ',
    '$argon2id$v=19$m=19456,t=2,p=1$BwcHBwcHBwcHBwcHBwcHBw==$CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk',
  ]) {
    assert.throws(() => decodePhc(bad), TypeError, bad);
  }
});

test('PHC bounds: at most 64 MiB and 4 passes; a stored hash above them fails verify like any wrong one', async () => {
  // Arrange
  const tail = '$BwcHBwcHBwcHBwcHBwcHBw$CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk';
  const phcOf = (m, t) => `$argon2id$v=19$m=${m},t=${t},p=1${tail}`;
  const hasher = createPasswordHasher({ argon2Impl: async () => Buffer.alloc(32) });

  // Act / Assert
  assert.equal(decodePhc(phcOf(65536, 4)).memory, 65536);
  for (const [m, t] of [[65537, 2], [262144, 2], [19456, 5], [19456, 10]]) {
    assert.throws(() => decodePhc(phcOf(m, t)), TypeError, `m=${m},t=${t}`);
    assert.equal(await hasher.verify(phcOf(m, t), 'a long enough password'), false, `m=${m},t=${t}`);
  }
});

test('verify spends a full hash on an unreadable hash or an over-long password, then answers false', async () => {
  // Arrange: a fake argon2 that notes what it was asked and answers the tag of any stored hash.
  const calls = [];
  const hasher = createPasswordHasher({ argon2Impl: async (p) => { calls.push(p); return Buffer.alloc(p.tagLength, 9); } });
  const good = encodePhc({ algorithm: 'argon2id', version: 19, memory: 19456, passes: 2, parallelism: 1,
    salt: Buffer.alloc(16, 7), hash: Buffer.alloc(32, 9) });

  // Act
  const unreadable = await hasher.verify('not a hash', 'a long enough password');
  const tooLong = await hasher.verify(good, 'x'.repeat(129));
  const fine = await hasher.verify(good, 'a long enough password');

  // Assert
  assert.equal(unreadable, false);
  assert.equal(tooLong, false, 'false even though the dummy hash "matched"');
  assert.equal(fine, true);
  assert.equal(calls.length, 3, 'one hash for each, the refused ones included');
  for (const p of calls.slice(0, 2)) {
    const { memory, passes, parallelism, tagLength } = p;
    assert.deepEqual({ memory, passes, parallelism, tagLength },
      { memory: HASH_PARAMS.memory, passes: HASH_PARAMS.passes, parallelism: HASH_PARAMS.parallelism, tagLength: HASH_PARAMS.tagLength },
      'the dummy hash costs what a real one does');
    assert.ok(p.message.length <= 128 * 4, 'an over-long password is not hashed whole');
  }
});

test('needsRehash: true when stored parameters are weaker than the current ones', () => {
  const base = { algorithm: 'argon2id', version: 19, memory: 19456, passes: 2, parallelism: 1,
    salt: Buffer.alloc(16, 1), hash: Buffer.alloc(32, 2) };
  assert.equal(needsRehash(encodePhc(base)), false);
  assert.equal(needsRehash(encodePhc({ ...base, memory: 4096 })), true);
  assert.equal(needsRehash(encodePhc({ ...base, passes: 1 })), true);
  assert.equal(needsRehash(encodePhc({ ...base, hash: Buffer.alloc(16, 2) })), true);
  assert.equal(needsRehash(encodePhc({ ...base, memory: 65536, passes: 3 })), false, 'stronger is fine');
  assert.equal(needsRehash('garbage'), true);
});

test('at most 4 hashes run at once; the rest wait in line; a flood beyond the queue is refused', async () => {
  let active = 0; let peak = 0;
  const argon2Impl = async () => {
    active += 1; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    return Buffer.alloc(32);
  };
  const hasher = createPasswordHasher({ argon2Impl, maxConcurrent: 4, maxQueue: 6 });
  const jobs = Array.from({ length: 10 }, () => hasher.hash('long enough password'));
  await assert.rejects(hasher.hash('one too many please'), PasswordHashBusyError);
  await Promise.all(jobs);
  assert.equal(peak, 4);
});

test('hashing takes at most half the libuv thread pool, so fs, dns and zlib keep the rest', () => {
  assert.equal(hashConcurrency({}), 2, 'the default pool is 4');
  assert.equal(hashConcurrency({ UV_THREADPOOL_SIZE: '12' }), 6, 'the Dockerfile sets 12');
  assert.equal(hashConcurrency({ UV_THREADPOOL_SIZE: '3' }), 1);
  assert.equal(hashConcurrency({ UV_THREADPOOL_SIZE: '1' }), 1, 'never less than one');
  for (const bad of ['', 'abc', '0', '-4', '2.5']) assert.equal(hashConcurrency({ UV_THREADPOOL_SIZE: bad }), 2, bad);
});

test('semaphore: runs in order of arrival and frees its slot when a task fails', async () => {
  const sem = createSemaphore({ max: 1, maxQueue: 10 });
  const order = [];
  await Promise.allSettled([
    sem.run(async () => { order.push(1); throw new Error('fail'); }),
    sem.run(async () => { order.push(2); }),
    sem.run(async () => { order.push(3); }),
  ]);
  assert.deepEqual(order, [1, 2, 3]);
  assert.deepEqual(sem.stats(), { active: 0, waiting: 0 });
  assert.throws(() => createSemaphore({ max: 0 }), RangeError);
});

test('policy: 12 to 128 characters, counted after NFKC, any characters, no composition rules', () => {
  assert.deepEqual(checkPasswordPolicy('short pass1'), { ok: false, problems: ['too_short'] });
  assert.equal(checkPasswordPolicy('lowercase only words here').ok, true);
  assert.equal(checkPasswordPolicy('\u{1F512}\u{1F511}'.repeat(6)).ok, true, '12 emoji are 12 characters');
  assert.deepEqual(checkPasswordPolicy('y'.repeat(129)).problems, ['too_long']);
  assert.equal(checkPasswordPolicy('z'.repeat(128)).ok, true);
  assert.throws(() => checkPasswordPolicy(null), TypeError);
});

test('policy: common breached passwords are refused, whatever the case', () => {
  assert.equal(isCommonPassword('password1234'), true);
  assert.equal(isCommonPassword('PassWord1234'), true);
  assert.deepEqual(checkPasswordPolicy('Password1234').problems, ['common']);
  assert.equal(isCommonPassword('violet tram under the moss'), false);
});

test('policy: spaces at the ends, invisible characters and doubled spaces do not hide a common password', () => {
  for (const disguised of [
    ' password1234', 'password1234 ', '\tpassword1234\n', 'pass\u200Bword1234', '\u00ADpassword1234',
    'password1234\uFEFF', 'pass\u2060word\u200D1234', 'guns  and\u3000robots', ' Mot\u00A0de   passe ',
  ]) {
    assert.equal(isCommonPassword(disguised), true, JSON.stringify(disguised));
    assert.ok(checkPasswordPolicy(disguised.padEnd(12, ' ')).problems.includes('common'), JSON.stringify(disguised));
  }
  assert.equal(isCommonPassword('guns and robots and more'), false);
});

test('policy: an invisible character does not hide the email\'s local part', () => {
  assert.deepEqual(checkPasswordPolicy('hello arjun\u200B.mehta friend', { email: 'arjun.mehta@example.com' }).problems,
    ['contains_email']);
});

test('policy: a password containing the email\'s local part is refused', () => {
  assert.deepEqual(checkPasswordPolicy('my name is Arjun.Mehta ok', { email: 'arjun.mehta@example.com' }).problems,
    ['contains_email']);
  assert.equal(checkPasswordPolicy('a long enough password', { email: 'jo@example.com' }).ok, true,
    'a local part under 3 characters is not checked');
});
