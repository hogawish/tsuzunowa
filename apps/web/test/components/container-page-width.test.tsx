import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { Container } from '@colanode/ui/components/layouts/containers/container';

vi.mock('@colanode/ui/contexts/app', () => ({
  useApp: () => ({ type: 'desktop' }),
}));
vi.mock('@colanode/ui/hooks/use-reading-position', () => ({
  useReadingPosition: () => ({ scrollId: undefined, returning: false }),
}));
vi.mock('@colanode/ui/hooks/use-is-mobile', () => ({
  useIsMobile: () => false,
}));

// The scroll area wraps everything on the page in a box that grows to the
// widest thing in it. A view's toolbar is sized to the page, so without this
// override it lands at the far right of the widest table, out of reach, and a
// narrow table carries the wide one's blank space beside it.
it('holds the page to the width of the viewport, not to its widest content', () => {
  const { container } = render(
    <Container type="full">
      <p>page</p>
    </Container>
  );

  const viewport = container.querySelector(
    '[data-slot="scroll-area-viewport"]'
  );
  expect(viewport).not.toBeNull();

  const grows = viewport!.firstElementChild as HTMLElement | null;
  expect(grows).not.toBeNull();
  // If this stops being the box that grows, the override below is aimed at
  // nothing and the page silently follows its content again.
  expect(grows!.tagName).toBe('DIV');
  expect(grows!.style.display).toBe('table');
  expect(grows!.textContent).toContain('page');

  expect(viewport!.className).toContain('[&>div]:block!');
  expect(viewport!.className).toContain('[&>div]:w-full!');
});
