import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';

import { FileNotUploaded } from '@colanode/ui/components/files/file-not-uploaded';

it('says a file has not arrived yet while its space is still being read', () => {
  render(<FileNotUploaded mimeType="image/png" loading />);
  expect(
    screen.getByText('This file has not arrived on this device yet.')
  ).toBeTruthy();
  // Nothing is said to be missing before this device has finished reading.
  expect(screen.queryByText(/have not been uploaded/)).toBeNull();
});

it('names a file whose contents are missing once its space has been read', () => {
  render(
    <FileNotUploaded
      mimeType="video/mp4"
      name="tour.mp4"
      size={30 * 1024 ** 2}
    />
  );
  expect(screen.getByText('tour.mp4')).toBeTruthy();
  expect(screen.getByText(/have not been uploaded.*30 MB/)).toBeTruthy();
});
