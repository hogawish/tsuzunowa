import type { FakerAccount } from '../../types';

const person = (key: string, name: string): FakerAccount & { key: string } => ({
  key,
  name,
  email: `${key}@example.com`,
  password: `sample-${key}`,
});

/** Everybody here is made up. The first one owns the workspace. */
export const people = [
  person('maya', 'Maya Okafor'),
  person('theo', 'Theo Lindqvist'),
  person('priya', 'Priya Raman'),
  person('diego', 'Diego Salcedo'),
  person('ines', 'Ines Moreau'),
  person('jonah', 'Jonah Feld'),
  person('leila', 'Leila Haddad'),
  person('sam', 'Sam Whitlock'),
  person('noor', 'Noor Aziz'),
  person('marcus', 'Marcus Tully'),
  person('elena', 'Elena Petrov'),
  person('kit', 'Kit Brennan'),
];
