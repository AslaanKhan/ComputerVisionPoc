import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QR_TEXT_MAX, cleanQrText, parseRecorderQr, suggestedQrName } from '../public/js/qr-parse.js';

// Sample strings. None was read from our own recorders yet: each test says where its format comes from.

test('cleanQrText keeps printable text and line breaks, drops control and non-ASCII characters', () => {
  // Arrange
  const raw = 'ABC\u0000\u0007DEF\r\nGHI\u200b\u00e9<b>';

  // Act
  const { text, cut } = cleanQrText(raw);

  // Assert
  assert.equal(text, 'ABCDEF\r\nGHI<b>');
  assert.equal(cut, false);
});

test('cleanQrText caps very long text and says so', () => {
  const { text, cut } = cleanQrText('A'.repeat(QR_TEXT_MAX + 50));
  assert.equal(text.length, QR_TEXT_MAX);
  assert.equal(cut, true);
});

test('cleanQrText accepts anything (numbers, null) without throwing', () => {
  assert.equal(cleanQrText(null).text, '');
  assert.equal(cleanQrText(undefined).text, '');
  assert.equal(cleanQrText(12345).text, '12345');
});

test('Dahua/Imou field list {SN:…,DT:…,SC:…,NC:…} gives serial, model and safety code', () => {
  // Format documented (Imou, a Dahua brand) at https://cctvapp.net/2024/05/21/cau-truc-ma-qr-code-tren-camera-imou/
  const result = parseRecorderQr('{SN:7H056D3FPAZ8961,DT:IPC-C22EP-imou,SC:L2565F3A,NC:005}');

  assert.equal(result.format, 'dahua-fields');
  assert.equal(result.brand, 'cpplus');
  assert.equal(result.serial, '7H056D3FPAZ8961');
  assert.equal(result.model, 'IPC-C22EP-imou');
  assert.equal(result.code, 'L2565F3A');
  assert.equal(result.confidence, 'documented');
});

test('Dahua field list without braces, with spaces, semicolons or line breaks, still reads', () => {
  // Inferred variants of the documented format (CP Plus labels not seen yet).
  for (const text of ['SN: 6J0123ABCD12345 , DT: DHI-NVR4108HS-4KS2', 'sn:6J0123ABCD12345;dt:DHI-NVR4108HS-4KS2', 'SN:6J0123ABCD12345\r\nDT:DHI-NVR4108HS-4KS2']) {
    const result = parseRecorderQr(text);
    assert.equal(result.serial, '6J0123ABCD12345', text);
    assert.equal(result.model, 'DHI-NVR4108HS-4KS2', text);
    assert.equal(result.code, '', text);
  }
});

test('Dahua field list with only SN and SC (no model) reads', () => {
  // Documented template for IPC-A22EP-L on the same page: {SN:…,SC:…,PID:…}
  const result = parseRecorderQr('{SN:5F01234PAZ12345,SC:abcd1234,PID:WKuVw9K2}');
  assert.equal(result.serial, '5F01234PAZ12345');
  assert.equal(result.code, 'abcd1234');
  assert.equal(result.model, '');
});

test('a bare 15-character Dahua/CP Plus serial is read as a CP Plus serial (inferred)', () => {
  // Inferred: Dahua and CP Plus P2P pages show a QR of the serial number alone.
  const result = parseRecorderQr('6J0123ABCD12345');
  assert.equal(result.format, 'dahua-serial');
  assert.equal(result.brand, 'cpplus');
  assert.equal(result.serial, '6J0123ABCD12345');
  assert.equal(result.confidence, 'inferred');
});

test('Hikvision label lines (address, serial, verification code, model) give all parts', () => {
  // Inferred: Hikvision says the label QR holds model, serial and verification code
  // (https://www.hikvision.com/content/dam/hikvision/ca/how-to-document/Adding-a-device-to-hik-connect-app-by-serial-number-and-verification-code.pdf);
  // the exact layout (one part per line, CR LF) is not documented.
  const result = parseRecorderQr('www.hik-connect.com\r\nJ13218363\r\nABCDEF\r\nDS-7608NI-K2');

  assert.equal(result.format, 'hik-label');
  assert.equal(result.brand, 'hikvision');
  assert.equal(result.serial, 'J13218363');
  assert.equal(result.code, 'ABCDEF');
  assert.equal(result.model, 'DS-7608NI-K2');
  assert.equal(result.confidence, 'inferred');
});

test('Hikvision label parts in another order, or separated by spaces, still read', () => {
  for (const text of ['DS-2CD2143G0-I D12345678 QWERTY', 'QWERTY\nD12345678\nDS-2CD2143G0-I', 'ys7.com\r\n123456789\r\nQWERTY']) {
    const result = parseRecorderQr(text);
    assert.equal(result.brand, 'hikvision', text);
    assert.ok(['D12345678', '123456789'].includes(result.serial), text);
    assert.equal(result.code, 'QWERTY', text);
  }
});

test('a bare Hikvision short serial (one letter and eight digits) reads as Hikvision', () => {
  const result = parseRecorderQr('J13218363');
  assert.equal(result.brand, 'hikvision');
  assert.equal(result.serial, 'J13218363');
  assert.equal(result.format, 'hik-label');
});

test('a Hikvision full serial gives the model and the 9-character serial inside it', () => {
  // Inferred from Hikvision's full serial layout: model, date (yyyymmdd), 4 letters, short serial, optional letters.
  const result = parseRecorderQr('DS-7608NI-K220200615CCRRJ13218363WCVU');
  assert.equal(result.format, 'hik-serial-full');
  assert.equal(result.brand, 'hikvision');
  assert.equal(result.model, 'DS-7608NI-K2');
  assert.equal(result.serial, 'J13218363');
});

test('a web link with a serial in it gives that serial and is never treated as an address to open', () => {
  // Inferred: phone-app share codes can be links; only a serial parameter is read from them.
  const result = parseRecorderQr('https://www.hik-connect.com/devices/add?deviceSerial=J13218363&model=DS-7608NI-K2');
  assert.equal(result.format, 'app-link');
  assert.equal(result.brand, 'hikvision');
  assert.equal(result.serial, 'J13218363');
});

test('a web link without a serial (e.g. a share code) gives no serial and a plain note', () => {
  const result = parseRecorderQr('https://example.com/share/AbCdEf0123456789');
  assert.equal(result.format, 'app-link');
  assert.equal(result.serial, '');
  assert.match(result.note, /link/i);
});

test('unknown text gives no serial but offers its parts to pick from', () => {
  // Arrange
  const text = 'Model: XYZ-100 / ID: Q7W8E9R0T1 / Lot 2024';

  // Act
  const result = parseRecorderQr(text);

  // Assert
  assert.equal(result.format, 'unknown');
  assert.equal(result.serial, '');
  assert.ok(result.candidates.includes('Q7W8E9R0T1'));
  assert.ok(result.candidates.includes('XYZ-100'));
  assert.ok(result.candidates.every((c) => /^[A-Za-z0-9_-]{4,64}$/.test(c)));
  assert.equal(result.text, text);
});

test('empty text, or text with only control characters, is unknown with nothing to pick', () => {
  for (const raw of ['', '   ', '\u0000\u0001', null]) {
    const result = parseRecorderQr(raw);
    assert.equal(result.format, 'unknown');
    assert.equal(result.serial, '');
    assert.deepEqual(result.candidates, []);
  }
});

test('hostile text never yields a serial with quotes, angle brackets or spaces', () => {
  const result = parseRecorderQr('{SN:"><img src=x onerror=alert(1)>,DT:<script>}');
  assert.equal(result.serial, '');
  assert.equal(result.model, '');
  result.candidates.forEach((c) => assert.match(c, /^[A-Za-z0-9_-]+$/));
});

test('suggestedQrName names the recorder after its brand and model, else its serial', () => {
  assert.equal(suggestedQrName({ brand: 'hikvision', model: 'DS-7608NI-K2', serial: 'J13218363' }), 'Hikvision DS-7608NI-K2');
  assert.equal(suggestedQrName({ brand: 'cpplus', model: '', serial: '6J0123ABCD12345' }), 'CP Plus 6J0123ABCD12345');
  assert.equal(suggestedQrName({ brand: null, model: '', serial: 'ABC123' }), 'Recorder ABC123');
  assert.equal(suggestedQrName({ brand: null, model: '', serial: '' }), '');
});

test('suggestedQrName never goes over the 60 characters the name field takes', () => {
  // Arrange: the longest model (48) and serial (64) the parser lets through
  const longModel = `DS-${'A'.repeat(45)}`;
  const longSerial = 'S'.repeat(64);

  // Act
  const names = [
    suggestedQrName({ brand: 'hikvision', model: longModel, serial: '' }),
    suggestedQrName({ brand: 'cpplus', model: '', serial: longSerial }),
  ];

  // Assert
  names.forEach((name) => assert.ok(name.length <= 60, `${name.length}: ${name}`));
  assert.ok(names[1].startsWith('CP Plus SSS'));
});
