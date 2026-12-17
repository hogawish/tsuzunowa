import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { AccountPasswordChange } from '@colanode/ui/components/accounts/account-password-change';

it('checks confirmation and sends the current and new passwords for the selected account', async () => {
  const executeMutation = vi.fn().mockResolvedValue({
    success: true,
    output: { success: true },
  });
  window.colanode = { executeMutation } as never;
  render(<AccountPasswordChange accountId="test-account" />);

  const current = screen.getByLabelText<HTMLInputElement>('Current password');
  const newPassword = screen.getByLabelText<HTMLInputElement>('New password');
  const confirmation = screen.getByLabelText<HTMLInputElement>(
    'Confirm new password'
  );
  const submit = screen.getByRole('button', { name: 'Change password' });

  fireEvent.change(current, { target: { value: 'ExistingPass!' } });
  fireEvent.change(newPassword, { target: { value: 'ReplacementPass!' } });
  fireEvent.change(confirmation, { target: { value: 'DifferentPass!' } });
  fireEvent.click(submit);
  expect(screen.getByRole('alert')).toHaveTextContent(
    'The new passwords do not match.'
  );
  expect(executeMutation).not.toHaveBeenCalled();

  fireEvent.change(confirmation, { target: { value: 'ReplacementPass!' } });
  fireEvent.click(submit);
  expect(await screen.findByRole('status')).toHaveTextContent(
    'Password changed. Other devices have been signed out.'
  );
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'account.password.change',
    accountId: 'test-account',
    currentPassword: 'ExistingPass!',
    newPassword: 'ReplacementPass!',
  });
  expect(current.value).toBe('');
  expect(newPassword.value).toBe('');
  expect(confirmation.value).toBe('');
});
