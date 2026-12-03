import { ExternalLink, Plug } from 'lucide-react';
import { useState } from 'react';

import { BreadcrumbItem } from '@colanode/ui/components/layouts/containers/breadcrumb-item';
import { Container } from '@colanode/ui/components/layouts/containers/container';
import { Button } from '@colanode/ui/components/ui/button';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useServer } from '@colanode/ui/contexts/server';
import { defaultIcons } from '@colanode/ui/lib/assets';
import {
  getBridgeLinks,
  getBridgeMcpExample,
} from '@colanode/ui/lib/bridge-settings';

export const IntegrationsContainer = () => {
  const server = useServer();
  const links = getBridgeLinks(server.attributes.integrations);
  const [copyStatus, setCopyStatus] = useState('');

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatus(
        'Copied. Replace the placeholder with your own Bridge API key in your MCP client.'
      );
    } catch {
      setCopyStatus('Could not copy. Select and copy the example below.');
    }
  };

  return (
    <Container
      type="full"
      breadcrumb={
        <BreadcrumbItem
          id="integrations"
          avatar={defaultIcons.apps}
          name="Integrations"
        />
      }
    >
      <div className="max-w-3xl space-y-6 pb-8">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight">
            Integrations
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">
            Connect agents and other tools to {server.name}.
          </p>
          <Separator className="mt-3" />
        </div>
        <section
          aria-labelledby="bridge-heading"
          className="rounded-xl border p-5 space-y-5"
        >
          <div className="flex items-center gap-3">
            <Plug className="size-5 shrink-0" />
            <h3 id="bridge-heading" className="text-lg font-semibold">
              Tsuzunowa Bridge
            </h3>
          </div>
          <p className="text-sm text-muted-foreground">
            Bridge provides MCP and REST access using a Tsuzunowa account. It is
            a separate service with its own administration.
          </p>
          {links ? (
            <>
              <div className="rounded-lg bg-muted p-3 text-sm space-y-1">
                <p className="font-medium">Connection address configured</p>
                <p>
                  This does not verify availability, an API key, or the
                  connected account. Your agent Plugin can verify its account
                  with tsuzunowa_connection_status.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button asChild>
                  <a
                    href={links.adminUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Open Bridge administration <ExternalLink />
                  </a>
                </Button>
                <Button variant="outline" asChild>
                  <a
                    href={links.docsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    API documentation <ExternalLink />
                  </a>
                </Button>
              </div>
              <p className="text-sm text-muted-foreground">
                Administration requires separate Bridge administrator access.
                Your Tsuzunowa role alone does not grant it.
              </p>
              <dl className="grid gap-2 text-sm sm:grid-cols-[100px_minmax(0,1fr)]">
                <dt className="text-muted-foreground">Bridge</dt>
                <dd className="font-mono break-all">{links.baseUrl}</dd>
                <dt className="text-muted-foreground">MCP</dt>
                <dd className="font-mono break-all">{links.mcpUrl}</dd>
                <dt className="text-muted-foreground">REST</dt>
                <dd className="font-mono break-all">{links.restUrl}</dd>
              </dl>
            </>
          ) : (
            <div className="rounded-lg bg-muted p-3 text-sm space-y-2">
              <p className="font-medium">Bridge address not configured</p>
              <p>
                Ask the server operator to set integrations.bridge.baseUrl in
                the Tsuzunowa server configuration. Use the Bridge base address
                reachable from your device.
              </p>
              <pre className="overflow-auto rounded border p-3 text-xs">
                {
                  '"integrations": {\n  "bridge": { "baseUrl": "https://bridge.example.com/" }\n}'
                }
              </pre>
              <p>
                The address is public connection information. Keep API keys and
                passwords out of this setting.
              </p>
            </div>
          )}
          <div className="space-y-3">
            <h4 className="font-semibold">What to configure</h4>
            <ol className="list-decimal space-y-2 pl-5 text-sm">
              <li>
                In Bridge administration, register the Tsuzunowa account the
                tool should use and issue its API key. Key management and
                rotation happen there.
              </li>
              <li>
                In your MCP client, set the MCP URL (including its trailing
                slash) and that account’s Bridge API key. The example below
                contains a placeholder only.
              </li>
              <li>
                In Tsuzunowa, manage Workspace membership, groups and Space/page
                permissions. Bridge operations use the connected account’s
                permissions.
              </li>
              <li>
                Verify the connected account, then save a test page and read it
                back before using the integration for your work.
              </li>
            </ol>
          </div>
          {links && (
            <details className="rounded-lg border p-3">
              <summary className="cursor-pointer text-sm font-medium">
                MCP connection example
              </summary>
              <pre className="mt-3 overflow-auto rounded bg-muted p-3 text-xs">
                {getBridgeMcpExample(links.mcpUrl)}
              </pre>
              <Button
                className="mt-3"
                variant="outline"
                onClick={() => copy(getBridgeMcpExample(links.mcpUrl))}
              >
                Copy MCP example
              </Button>
              <p role="status" className="mt-2 text-sm text-muted-foreground">
                {copyStatus}
              </p>
            </details>
          )}
        </section>
      </div>
    </Container>
  );
};
