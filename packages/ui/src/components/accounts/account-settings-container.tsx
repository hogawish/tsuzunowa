import { AccountDelete } from '@colanode/ui/components/accounts/account-delete';
import { AccountPasswordChange } from '@colanode/ui/components/accounts/account-password-change';
import { AccountSettingsBreadcrumb } from '@colanode/ui/components/accounts/account-settings-breadcrumb';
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
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const AccountSettingsContainer = () => {
  const { type } = useApp();
  const { openInNewTab, setOpenInNewTab } = usePageLinkPreference();
  const { accountId } = useWorkspace();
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

        <AccountPasswordChange key={accountId} accountId={accountId} />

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
