import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseCsvLine, parseInviteCsv } from './csv';

test('reads a quoted field that contains a comma', () => {
  assert.deepEqual(parseCsvLine('a,"b,c",d'), ['a', 'b,c', 'd']);
});

test('reads a doubled quote inside a quoted field', () => {
  assert.deepEqual(parseCsvLine('a,"say ""hi""",c'), ['a', 'say "hi"', 'c']);
});

test('accepts a spreadsheet file: byte order mark, CRLF, any column order', () => {
  const { rows, rejected } = parseInviteCsv(
    '\uFEFFnote,role,email\r\nAda,collaborator,ada@example.com\r\n'
  );
  assert.equal(rejected.length, 0);
  assert.deepEqual(rows, [
    { email: 'ada@example.com', role: 'collaborator', note: 'Ada' },
  ]);
});

test('lowercases the address and the role', () => {
  const { rows } = parseInviteCsv('email,role\nAda@Example.COM,Collaborator\n');
  assert.equal(rows[0]?.email, 'ada@example.com');
  assert.equal(rows[0]?.role, 'collaborator');
});

test('rejects a bad address, an unknown role and a repeat, and keeps the rest', () => {
  const { rows, rejected } = parseInviteCsv(
    [
      'email,role,note',
      'ada@example.com,collaborator,first',
      'not-an-address,collaborator,bad',
      'bob@example.com,wizard,unknown role',
      'ADA@example.com,guest,repeat',
      'cat@example.com,guest,kept',
    ].join('\n')
  );
  assert.deepEqual(
    rows.map((row) => row.email),
    ['ada@example.com', 'cat@example.com']
  );
  assert.deepEqual(
    rejected.map((row) => row.why),
    ['not an email address', 'unknown role: wizard', 'already on line 2']
  );
  // The line numbers are the ones a person sees in their editor.
  assert.deepEqual(
    rejected.map((row) => row.line),
    [3, 4, 5]
  );
});

test('refuses "none", which means no longer a member', () => {
  const { rows, rejected } = parseInviteCsv('email,role\nada@example.com,none\n');
  assert.equal(rows.length, 0);
  assert.equal(rejected[0]?.why, 'unknown role: none');
});

test('needs both required columns', () => {
  assert.throws(() => parseInviteCsv('email,note\nada@example.com,Ada\n'), {
    message: 'The CSV needs an "email" column and a "role" column.',
  });
});

test('skips blank lines rather than rejecting them', () => {
  const { rows, rejected } = parseInviteCsv(
    'email,role\n\nada@example.com,guest\n\n'
  );
  assert.equal(rows.length, 1);
  assert.equal(rejected.length, 0);
});
