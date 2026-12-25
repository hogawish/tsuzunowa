import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, expect, it } from 'vitest';

afterEach(() => {
  document.documentElement.className = '';
  document.head.innerHTML = '';
});

it('has the browser draw its own parts to match the theme', () => {
  const css = readFileSync(
    resolve(__dirname, '../../../../packages/ui/src/styles/globals.css'),
    'utf8'
  );
  const style = document.createElement('style');
  style.textContent =
    css.match(/:root[^{},]*\{\s*color-scheme:[^}]*\}/g)?.join('\n') ?? '';
  document.head.appendChild(style);

  const root = document.documentElement;
  const scheme = () => getComputedStyle(root).getPropertyValue('color-scheme');
  expect(scheme()).toBe('light');
  root.classList.add('dark', 'theme-tsuzunowa');
  expect(scheme()).toBe('dark');
  root.classList.remove('dark');
  expect(scheme()).toBe('light');
});
