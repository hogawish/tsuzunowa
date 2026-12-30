import { Trash2 } from 'lucide-react';

import { AvatarUpload } from '@colanode/ui/components/avatars/avatar-upload';
import { EmojiPicker } from '@colanode/ui/components/emojis/emoji-picker';
import { IconPicker } from '@colanode/ui/components/icons/icon-picker';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@colanode/ui/components/ui/tabs';
import { useHasServer } from '@colanode/ui/contexts/server';

interface AvatarPickerProps {
  /** An emoji also comes with its code points, joined by hyphens. */
  onPick: (avatar: string, codePoints?: string) => void;
  /** Left out when there is no icon to remove. */
  onRemove?: () => void;
  /** Whether the icons of the app can be picked too. */
  withIcons?: boolean;
}

export const AvatarPicker = ({
  onPick,
  onRemove,
  withIcons = true,
}: AvatarPickerProps) => {
  const hasServer = useHasServer();
  return (
    <Tabs defaultValue="emojis" className="p-1">
      <div className="flex items-center gap-1">
        <TabsList className="grid flex-1 auto-cols-fr grid-flow-col">
          <TabsTrigger value="emojis">Emojis</TabsTrigger>
          {withIcons && <TabsTrigger value="icons">Icons</TabsTrigger>}
          {/* Own pictures are kept by the server. */}
          {hasServer && <TabsTrigger value="custom">Custom</TabsTrigger>}
        </TabsList>
        {onRemove && (
          <Button type="button" variant="ghost" size="sm" onClick={onRemove}>
            <Trash2 className="size-4" />
            Remove
          </Button>
        )}
      </div>
      <TabsContent value="emojis">
        <EmojiPicker
          onPick={(emoji, skinTone) => {
            const skin = emoji.skins[skinTone];
            if (skin) {
              onPick(skin.id, skin.unified);
            }
          }}
        />
      </TabsContent>
      {withIcons && (
        <TabsContent value="icons">
          <IconPicker
            onPick={(icon) => {
              onPick(icon.id);
            }}
          />
        </TabsContent>
      )}
      <TabsContent value="custom">
        <AvatarUpload
          onUpload={(id) => {
            onPick(id);
          }}
        />
      </TabsContent>
    </Tabs>
  );
};
