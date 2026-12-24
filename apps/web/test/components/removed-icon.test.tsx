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
  const kept = '01jhzfk2v4b0bczdt3yv4np9avic';
  expect(draw(page, kept)).toContain(kept);
  const simpleIcon = '01jhzfppvwycfk20ghg42b8kcyic';
  const remixLogo = '01jhzfk43p2sppraajaetrzbxxic';
  expect(draw(page, simpleIcon)).toBe(draw(page));
  expect(draw(page, remixLogo)).toBe(draw(page));
  expect(draw(page)).toContain('/assets/');
});
