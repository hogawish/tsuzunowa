import { IdType, isIdOfType } from '@colanode/core/lib/id';

// An icon is one emoji or the ID of an uploaded image. Anything else, such as
// an address, is never shown, so a page cannot make a reader load it.
const emoji =
  /^(?:\p{Regional_Indicator}{2}|\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{1,10}\u{E007F}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)$/u;

export const readContainerEmoji = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= 32 && emoji.test(value)
    ? value
    : null;

/** The ID the server gave an image that was uploaded as an icon. */
export const readContainerImage = (value: unknown): string | null =>
  typeof value === 'string' &&
  /^[0-9a-z]{28}$/.test(value) &&
  isIdOfType(value, IdType.Avatar)
    ? value
    : null;

export const readContainerIcon = (value: unknown): string | null =>
  readContainerEmoji(value) ?? readContainerImage(value);
