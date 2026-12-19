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
  const { rows, rejected } = parseInviteCsv(
    'email,role\nada@example.com,none\n'
  );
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

test('quoted LF and CRLF notes cannot introduce an invitation', () => {
  for (const newline of ['\n', '\r\n']) {
    const result = parseInviteCsv(
      [
        'email,role,note',
        'alice@example.test,guest,"First line',
        'bob@example.test,admin,inside the note"',
        'cat@example.test,guest,last',
      ].join(newline)
    );
    assert.deepEqual(
      result.rows.map((row) => row.email),
      ['alice@example.test', 'cat@example.test']
    );
    assert.equal(
      result.rows[0]?.note,
      'First line' + newline + 'bob@example.test,admin,inside the note'
    );
  }
});

test('fatal quote, header and column errors abort the whole file', () => {
  for (const text of [
    'email,role\na@example.test,guest\nb@example.test,"admin',
    'email,role\na@example.test,gu"est',
    'email,role\na@example.test,"guest"extra',
    'email,ROLE,role\na@example.test,guest,admin',
    'email,role,\na@example.test,guest,note',
    'email,role\na@example.test,guest,extra',
    'email,role,note\na@example.test,guest',
  ])
    assert.throws(() => parseInviteCsv(text));
});

test('physical line numbers remain correct after a multiline field', () => {
  const result = parseInviteCsv(
    'email,role,note\na@example.test,guest,"a\nb"\ninvalid,guest,note'
  );
  assert.equal(result.rejected[0]?.line, 4);
});

test('normalizes email and role whitespace for every supported invitation role', () => {
  const result = parseInviteCsv(
    ' ROLE , email \n Owner , OWNER@Example.test \n Admin , ADMIN@Example.test \n Collaborator , COLLABORATOR@Example.test \n Guest , GUEST@Example.test '
  );
  assert.deepEqual(
    result.rows.map(({ email, role }) => ({ email, role })),
    ['owner', 'admin', 'collaborator', 'guest'].map((role) => ({
      email: role + '@example.test',
      role,
    }))
  );
});
