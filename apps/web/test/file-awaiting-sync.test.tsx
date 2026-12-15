import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';

import { FileNotUploaded } from '@colanode/ui/components/files/file-not-uploaded';

it('says a file has not arrived yet while its space is still being read', () => {
  render(<FileNotUploaded mimeType="image/png" loading />);
  expect(
    screen.getByText('This file has not arrived on this device yet.')
  ).toBeTruthy();
  // The author is not blamed for a file this device has not finished reading.
  expect(screen.queryByText(/author/)).toBeNull();
});

it('says a file was never finished once its space has been read', () => {
  render(<FileNotUploaded mimeType="image/png" />);
  expect(screen.getByText(/author/)).toBeTruthy();
});
