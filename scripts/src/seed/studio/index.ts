import type { SeedWorkspace, User } from '../types';
import { StudioBuilder, type StudioContent } from './builder';
import { databases } from './databases';
import * as english from './en';
import { icons } from './icons';
import { pages } from './pages';
import { people } from './people';

export type Sample = {
  workspace: SeedWorkspace;
  /** The accounts to make. The first one owns the workspace. */
  people: typeof people;
  content: StudioContent;
};

/** The samples by the name the seed command takes. */
export const samples: Record<string, Sample> = {
  studio: {
    workspace: {
      name: 'サンプルスタジオ',
      description: '架空のCG制作会社の見本です',
    },
    people,
    content: {
      space: {
        key: 'studio',
        name: 'サンプルスタジオ',
        description: '架空のCG制作会社の見本です',
        icon: icons.office,
        children: ['nmh-top', 'rkt-top'],
      },
      pages,
      databases,
    },
  },
  'studio-en': {
    workspace: {
      name: 'Tin Heron',
      description: 'A made-up animation studio',
    },
    people: english.people,
    content: english.content,
  },
};

/** Fills the accounts, given in the order of `people`, with the sample. */
export const generateStudio = (
  { people, content }: Sample,
  workspaceId: string,
  users: User[],
  now?: Date
) =>
  new StudioBuilder(
    workspaceId,
    new Map(people.map(({ key }, index) => [key, users[index]!])),
    now
  ).build(content);
