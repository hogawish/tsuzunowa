import type { StudioContent } from '../builder';
import { icons } from '../icons';
import { databases } from './databases';
import { pages } from './pages';

export { people } from './people';

export const content: StudioContent = {
  space: {
    key: 'studio',
    name: 'Tin Heron',
    description: 'A made-up animation studio',
    icon: icons.clapper,
    children: ['home'],
  },
  pages,
  databases,
};
