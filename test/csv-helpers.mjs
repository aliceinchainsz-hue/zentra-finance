import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Independent byte/parser oracle: no production formatter or browser helper is
// imported here. Quoted cells may contain literal newlines; record separators
// outside quotes must be CRLF and the delimiter must be a semicolon.
export function parseCsvBytes(value) {
  const bytes = Buffer.from(value);
  assert.ok(bytes.length >= 3, 'CSV includes a UTF-8 BOM');
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'CSV starts with exactly the UTF-8 BOM');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(3));
  const records = [];
  let record = [];
  let index = 0;
  while (index < text.length) {
    assert.equal(text[index++], '"', 'Every CSV cell is quoted');
    let cell = '';
    let closed = false;
    while (index < text.length) {
      const character = text[index++];
      if (character !== '"') { cell += character; continue; }
      if (text[index] === '"') { cell += '"'; ++index; continue; }
      closed = true;
      break;
    }
    assert.ok(closed, 'Quoted CSV cell terminates');
    record.push(cell);
    if (text[index] === ';') { ++index; continue; }
    assert.equal(text.slice(index, index + 2), '\r\n', 'CSV records terminate with CRLF');
    index += 2;
    records.push(record);
    record = [];
  }
  assert.equal(record.length, 0, 'CSV does not end with an incomplete record');
  assert.ok(records.length >= 2, 'CSV includes a header and explicit report metadata');
  assert.equal(new Set(records[0]).size, records[0].length, 'CSV header fields are unique');
  for (const row of records.slice(1)) assert.equal(row.length, records[0].length, 'CSV row width matches its header');
  return records;
}

export const sha256Bytes = bytes => createHash('sha256').update(bytes).digest('hex');

export function csvObjects(records) {
  const [headers, ...rows] = records;
  return rows.map(row => Object.fromEntries(headers.map((header, index) => [header, row[index]])));
}
