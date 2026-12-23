// Keep the icon out of the document text and never interpret it as a URL.
const emoji =
  /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)$/u;
export const containerIcon = (value: unknown) =>
  typeof value === 'string' && value.length <= 32 && emoji.test(value)
    ? value
    : null;

export const containerBackground = (value: unknown) =>
  typeof value === 'string' &&
  [
    'gray',
    'brown',
    'orange',
    'yellow',
    'green',
    'blue',
    'purple',
    'pink',
    'red',
  ].includes(value)
    ? value
    : null;

export const containerAttributes = (icon: unknown, background: unknown) => {
  const safeIcon = containerIcon(icon);
  const color = containerBackground(background);
  return {
    'data-type': 'container',
    ...(safeIcon && { 'data-icon': safeIcon }),
    ...(color && { 'data-block-background': color }),
  };
};
