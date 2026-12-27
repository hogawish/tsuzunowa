export type BlockAlignment = 'left' | 'center' | 'right';

export const readAlignment = (value: unknown): BlockAlignment | undefined =>
  value === 'left' || value === 'center' || value === 'right'
    ? value
    : undefined;

/** The alignment of text, or null where it is the usual one. */
export const readTextAlign = (value: unknown) => {
  const alignment = readAlignment(value);
  return alignment === 'left' ? null : (alignment ?? null);
};

export type ImageBlockLayout = {
  /** Of a file of any kind; the name is from when only images had one. */
  imageAlign?: BlockAlignment;
  imageWidth?: string;
};

export const readImageLayout = (
  attrs?: Record<string, unknown> | null
): ImageBlockLayout => {
  const imageAlign = readAlignment(attrs?.imageAlign);
  const width = attrs?.imageWidth;
  const match =
    typeof width === 'string'
      ? /^(\d+(?:\.\d+)?)(px|%)?$/.exec(width.trim())
      : null;
  const size = match ? Number(match[1]) : 0;
  const unit = match?.[2] ?? 'px';
  return {
    ...(imageAlign ? { imageAlign } : {}),
    ...(match &&
    Number.isFinite(size) &&
    size > 0 &&
    size <= (unit === '%' ? 100 : 10000)
      ? { imageWidth: `${size}${unit}` }
      : {}),
  };
};

export const imageLayoutStyle = (layout: ImageBlockLayout) => ({
  ...(layout.imageWidth && { width: layout.imageWidth, maxWidth: '100%' }),
  marginLeft:
    layout.imageAlign === 'center' || layout.imageAlign === 'right'
      ? 'auto'
      : 0,
  marginRight:
    layout.imageAlign === 'center' || layout.imageAlign === 'left' ? 'auto' : 0,
});

/** Whether a file that is not an image has been moved from the left. */
export const isMovedFile = ({ imageAlign }: ImageBlockLayout) =>
  imageAlign === 'center' || imageAlign === 'right';

export const readImportedImageLayout = (
  image: Element,
  figure: Element | null
): ImageBlockLayout => {
  const imageElement = image as HTMLElement;
  const figureElement = figure as HTMLElement | null;
  const elementWidth = imageElement.style?.width || image.getAttribute('width');
  const figureWidth = figureElement?.style.width;
  const marginAlign =
    imageElement.style?.marginLeft === 'auto'
      ? imageElement.style.marginRight === 'auto'
        ? 'center'
        : 'right'
      : imageElement.style?.marginRight === 'auto'
        ? 'left'
        : undefined;
  return readImageLayout({
    imageWidth:
      image.getAttribute('data-image-width') ||
      (elementWidth === '100%' && figureWidth ? figureWidth : elementWidth) ||
      figureWidth,
    imageAlign:
      image.getAttribute('data-image-align') ||
      figure?.getAttribute('data-image-align') ||
      image.getAttribute('align') ||
      figureElement?.style.textAlign ||
      marginAlign,
  });
};

export const applyExportedImageLayout = (
  image: HTMLImageElement,
  layout: ImageBlockLayout
) => {
  if (!layout.imageWidth && !layout.imageAlign) return;
  const style = imageLayoutStyle(layout);
  image.style.display = 'block';
  if (layout.imageWidth) {
    image.style.width = layout.imageWidth;
    image.dataset.imageWidth = layout.imageWidth;
  }
  if (layout.imageAlign) image.dataset.imageAlign = layout.imageAlign;
  image.style.marginLeft = String(style.marginLeft);
  image.style.marginRight = String(style.marginRight);
  image.style.maxWidth = '100%';
  image.style.height = 'auto';
};
