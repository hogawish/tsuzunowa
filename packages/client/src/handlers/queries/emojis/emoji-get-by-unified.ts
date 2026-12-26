import { mapEmoji } from '@colanode/client/lib/mappers';
import { ChangeCheckResult, QueryHandler } from '@colanode/client/lib/types';
import { EmojiGetByUnifiedQueryInput } from '@colanode/client/queries/emojis/emoji-get-by-unified';
import { AppService } from '@colanode/client/services/app-service';
import { EmojiSkin } from '@colanode/client/types/emojis';
import { Event } from '@colanode/client/types/events';

export class EmojiGetByUnifiedQueryHandler implements QueryHandler<EmojiGetByUnifiedQueryInput> {
  private readonly app: AppService;

  constructor(app: AppService) {
    this.app = app;
  }

  public async handleQuery(
    input: EmojiGetByUnifiedQueryInput
  ): Promise<EmojiSkin | null> {
    if (!this.app.assets.emojis || !/^[0-9a-f-]+$/.test(input.unified)) {
      return null;
    }

    const data = await this.app.assets.emojis
      .selectFrom('emojis')
      .selectAll()
      .where('skins', 'like', `%"${input.unified}"%`)
      .executeTakeFirst();

    return (
      (data &&
        mapEmoji(data).skins.find((skin) => skin.unified === input.unified)) ??
      null
    );
  }

  public async checkForChanges(
    _: Event,
    __: EmojiGetByUnifiedQueryInput,
    ___: EmojiSkin | null
  ): Promise<ChangeCheckResult<EmojiGetByUnifiedQueryInput>> {
    return {
      hasChanges: false,
    };
  }
}
