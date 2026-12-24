import { render } from '@testing-library/react';
import { expect, it } from 'vitest';

import { generateId, IdType } from '@colanode/core';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { AppContext } from '@colanode/ui/contexts/app';

const draw = (id: string, avatar?: string) =>
  render(
    <AppContext.Provider value={{ type: 'web' }}>
      <Avatar id={id} name="Example" avatar={avatar} />
    </AppContext.Provider>
  ).container.innerHTML;

it('draws the default icon for a page whose icon is no longer bundled', () => {
  const page = generateId(IdType.Page);
  const kept = generateId(IdType.Icon);
  expect(draw(page, kept)).toContain(kept);
  expect(draw(page, '01jhzfppvwycfk20ghg42b8kcyic')).toBe(draw(page));
  expect(draw(page)).toContain('/assets/');
});
