import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  serverConfigSchema,
  serverIntegrationsConfigSchema,
} from '@colanode/core';
import { IntegrationsContainer } from '@colanode/ui/components/app/integrations-container';
import { ServerContext } from '@colanode/ui/contexts/server';
import { getBridgeLinks } from '@colanode/ui/lib/bridge-settings';

vi.mock('@colanode/ui/components/layouts/containers/container', () => ({
  Container: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

const show = (integrations?: unknown) =>
  render(
    <ServerContext.Provider
      value={
        {
          name: 'Synthetic server',
          attributes: { integrations },
        } as React.ContextType<typeof ServerContext>
      }
    >
      <IntegrationsContainer />
    </ServerContext.Provider>
  );

describe('Bridge integration discovery', () => {
  it('keeps older server configurations valid', () => {
    expect(
      serverConfigSchema.parse({
        name: 'old',
        avatar: '',
        version: '0.4.7',
        sha: '',
      }).integrations
    ).toBeUndefined();
    show();
    expect(screen.getByText('Bridge address not configured')).toBeVisible();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('preserves a reverse-proxy prefix and the canonical MCP trailing slash', () => {
    expect(
      getBridgeLinks({
        bridge: { baseUrl: 'https://tools.example.com/services/bridge' },
      })
    ).toEqual({
      baseUrl: 'https://tools.example.com/services/bridge/',
      adminUrl: 'https://tools.example.com/services/bridge/admin',
      docsUrl: 'https://tools.example.com/services/bridge/docs',
      restUrl: 'https://tools.example.com/services/bridge/v1',
      mcpUrl: 'https://tools.example.com/services/bridge/mcp/',
    });
  });

  it.each([
    'javascript:alert(1)',
    'file:///C:/secret',
    '//example.com',
    'https://user:secret@example.com/',
    'https://example.com/?key=secret',
    'https://example.com/#secret',
  ])('rejects unsafe or credential-bearing metadata: %s', (baseUrl) => {
    expect(getBridgeLinks({ bridge: { baseUrl } })).toBeNull();
    expect(
      serverIntegrationsConfigSchema.safeParse({ bridge: { baseUrl } }).success
    ).toBe(false);
  });

  it('drops unexpected secret properties when parsing public metadata', () => {
    const metadata = serverIntegrationsConfigSchema.parse({
      bridge: { baseUrl: 'http://localhost:18786', apiKey: 'synthetic-secret' },
      password: 'synthetic-secret',
    });
    expect(metadata).toEqual({ bridge: { baseUrl: 'http://localhost:18786' } });
  });

  it('opens separate administration and copies only a placeholder, without probing the service', async () => {
    const fetch = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', fetch);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    show({ bridge: { baseUrl: 'http://localhost:18786' } });
    const admin = screen.getByRole('link', {
      name: 'Open Bridge administration',
    });
    expect(admin).toHaveAttribute('href', 'http://localhost:18786/admin');
    expect(admin).toHaveAttribute('target', '_blank');
    expect(admin).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByText('Connection address configured')).toBeVisible();
    fireEvent.click(screen.getByText('MCP connection example'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy MCP example' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    const snippet = JSON.parse(writeText.mock.calls[0][0]);
    expect(snippet.mcpServers.tsuzunowa).toEqual({
      url: 'http://localhost:18786/mcp/',
      headers: { Authorization: 'Bearer YOUR_BRIDGE_API_KEY' },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('offers a manual copy fallback when clipboard access fails', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    show({ bridge: { baseUrl: 'https://bridge.example.com/' } });
    fireEvent.click(screen.getByText('MCP connection example'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy MCP example' }));
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Could not copy')
    );
  });
});
