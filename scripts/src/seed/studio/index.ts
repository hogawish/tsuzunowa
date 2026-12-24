import type { User } from '../types';
import { StudioBuilder, type StudioContent } from './builder';
import { databases } from './databases';
import { icons } from './icons';
import { pages } from './pages';
import { people } from './people';

export { people };

export const studioContent: StudioContent = {
  space: {
    key: 'studio',
    name: 'サンプルスタジオ',
    description: '架空のCG制作会社の見本です',
    icon: icons.office,
    children: ['nmh-top', 'rkt-top'],
  },
  pages,
  databases,
};

/** Fills the accounts, given in the order of `people`, with the sample. */
export const generateStudio = (
  workspaceId: string,
  users: User[],
  now?: Date
) =>
  new StudioBuilder(
    workspaceId,
    new Map(people.map(({ key }, index) => [key, users[index]!])),
    now
  ).build(studioContent);
