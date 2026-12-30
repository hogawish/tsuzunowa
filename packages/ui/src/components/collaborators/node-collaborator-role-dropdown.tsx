import { Check, ChevronDown } from 'lucide-react';

import { getItemRoleName, type NodeRole, spaceRoleTexts } from '@colanode/core';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@colanode/ui/components/ui/dropdown-menu';

const spaceRoles = Object.keys(spaceRoleTexts) as NodeRole[];

interface NodeCollaboratorRoleDropdownProps {
  nodeType: string;
  value: NodeRole;
  onChange: (value: NodeRole) => void;
  canEdit: boolean;
}

export const NodeCollaboratorRoleDropdown = ({
  nodeType,
  value,
  onChange,
  canEdit,
}: NodeCollaboratorRoleDropdownProps) => {
  const currentName = getItemRoleName(nodeType, value);

  if (!canEdit) {
    return <p className="p-1 text-sm text-muted-foreground">{currentName}</p>;
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <p className="flex cursor-pointer flex-row items-center p-1 text-sm text-muted-foreground hover:bg-accent">
          {currentName}
          <ChevronDown className="ml-2 size-4 text-muted-foreground" />
        </p>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-72 max-w-[calc(100vw-1rem)]">
        {spaceRoles.map((role) => (
          <DropdownMenuItem
            key={role}
            onSelect={() => {
              onChange(role);
            }}
          >
            <div className="flex w-full flex-row items-center justify-between">
              <div className="flex w-full flex-col">
                <p className="mb-1 text-sm font-medium leading-none">
                  {getItemRoleName(nodeType, role)}
                </p>
                {nodeType !== 'chat' && (
                  <p className="text-sm text-muted-foreground">
                    {spaceRoleTexts[role].description}
                  </p>
                )}
              </div>
              {value === role && <Check className="mr-2 size-4" />}
            </div>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
