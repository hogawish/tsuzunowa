import { AccountDelete } from '@colanode/ui/components/accounts/account-delete';
import { AccountPasswordChange } from '@colanode/ui/components/accounts/account-password-change';
import { AccountSettingsBreadcrumb } from '@colanode/ui/components/accounts/account-settings-breadcrumb';
import { AccountSignInProvider } from '@colanode/ui/components/accounts/account-sign-in-provider';
import { AccountUpdate } from '@colanode/ui/components/accounts/account-update';
import {
  OwnAgentKeys,
  OwnManagementKeys,
} from '@colanode/ui/components/accounts/agent-keys';
import { Container } from '@colanode/ui/components/layouts/containers/container';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useApp } from '@colanode/ui/contexts/app';
import { usePageLinkPreference } from '@colanode/ui/contexts/page-link-preference';
import { useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useQuery } from '@colanode/ui/hooks/use-query';

export const AccountSettingsContainer = () => {
  const { type } = useApp();
  const { openInNewTab, setOpenInNewTab } = usePageLinkPreference();
  const { accountId } = useWorkspace();
  const hasProvider = !!useServer().attributes?.signInProvider;
  const own = useQuery(
    { type: 'sign-in-provider.own', accountId },
    { retry: false, enabled: hasProvider }
  ).data;
  return (
    <Container type="full" breadcrumb={<AccountSettingsBreadcrumb />}>
      <div className="max-w-4xl space-y-8">
        <div className="space-y-6">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">General</h2>
            <Separator className="mt-3" />
          </div>
          <AccountUpdate />
        </div>

        {hasProvider && own && (
          <AccountSignInProvider
            key={`provider-${accountId}`}
            accountId={accountId}
            own={own}
          />
        )}
        {!(hasProvider && own?.required) && (
          <AccountPasswordChange key={accountId} accountId={accountId} />
        )}

        {type === 'web' && (
          <div className="space-y-4">
            <div>
              <h2 className="text-2xl font-semibold tracking-tight">
                Navigation
              </h2>
              <Separator className="mt-3" />
            </div>
            <label className="flex w-fit items-center gap-2 text-sm">
              <Checkbox
                checked={openInNewTab}
                onCheckedChange={(checked) => setOpenInNewTab(checked === true)}
              />
              Open page links in documents in a new tab
            </label>
          </div>
        )}
        <OwnAgentKeys key={accountId} />
        <OwnManagementKeys key={accountId} />

        <div className="space-y-6">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">
              Danger Zone
            </h2>
            <Separator className="mt-3" />
          </div>
          <AccountDelete />
        </div>
      </div>
    </Container>
  );
};
