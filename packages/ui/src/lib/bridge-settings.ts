import { serverIntegrationsConfigSchema } from '@colanode/core';

export const getBridgeLinks = (input: unknown) => {
  const parsed = serverIntegrationsConfigSchema.safeParse(input);
  const value = parsed.success ? parsed.data.bridge?.baseUrl : undefined;
  if (!value) return null;
  const base = new URL(value);
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/`;
  return {
    baseUrl: base.href,
    adminUrl: new URL('admin', base).href,
    mcpUrl: new URL('mcp/', base).href,
    restUrl: new URL('v1', base).href,
    docsUrl: new URL('docs', base).href,
  };
};

export const getBridgeMcpExample = (mcpUrl: string) =>
  JSON.stringify(
    {
      mcpServers: {
        tsuzunowa: {
          url: mcpUrl,
          headers: { Authorization: 'Bearer YOUR_BRIDGE_API_KEY' },
        },
      },
    },
    null,
    2
  );
