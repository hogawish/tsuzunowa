import {
  readContainerEmoji,
  readContainerIcon,
  readContainerImage,
} from '@colanode/core';

// Keep the icon out of the document text and never interpret it as a URL.
export const containerIcon = readContainerIcon;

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
  const emoji = readContainerEmoji(icon);
  const image = readContainerImage(icon);
  const color = containerBackground(background);
  return {
    'data-type': 'container',
    ...(emoji && { 'data-icon': emoji }),
    // The styles draw it from the address that ContainerIcons gives this ID.
    ...(image && { 'data-icon-image': image }),
    ...(color && { 'data-block-background': color }),
  };
};
