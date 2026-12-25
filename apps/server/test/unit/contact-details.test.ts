// Added in the Tsuzunowa fork.
import { expect, it } from 'vitest';

import {
  canSeeEmailAddresses,
  hideContactDetails,
  hideEmailAddresses,
} from '@colanode/core';

it.each([
  ['owner', true],
  ['admin', true],
  ['collaborator', true],
  ['guest', false],
  ['none', false],
  [undefined, false],
] as const)('lets %s see addresses: %s', (role, expected) => {
  expect(canSeeEmailAddresses(role)).toBe(expected);
});

it.each([
  ['sample.taro@example.com', 'sample.taro'],
  ['Sample Taro <sample@mail.example.co.jp>', 'Sample Taro <sample>'],
  ['a@example.com / b@example.com', 'a / b'],
  // Not addresses.
  ['見本@本社', '見本@本社'],
  ['Team @ Work', 'Team @ Work'],
  ['Sample', 'Sample'],
  ['', ''],
])('shows the name %j as %j', (name, expected) => {
  expect(hideEmailAddresses(name)).toBe(expected);
});

it('keeps the field, because open clients store it as a required value', () => {
  expect(
    hideContactDetails({
      id: 'user',
      email: 'sample@example.com',
      name: 'Sample',
      customName: 'other@example.com',
    })
  ).toEqual({ id: 'user', email: '', name: 'Sample', customName: 'other' });
  expect(
    hideContactDetails({ email: 'a@example.com', name: 'A', customName: null })
  ).toEqual({ email: '', name: 'A', customName: null });
});
