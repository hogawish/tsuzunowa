const inertType = /^(?:image|audio|video)\/(?!.*xml)/;

/**
 * A URL that shows or saves a file. A browser that opens such a URL on its own
 * treats a `blob:` one as a page of this site, so only pictures, sound and
 * video keep their type there. An SVG picture can hold a page of its own; as a
 * `data:` URL it still draws, and belongs to no site. Everything else is plain
 * data to save.
 */
export const createFileUrl = async (file: Blob): Promise<string> => {
  const type = file.type.split(';')[0]!.trim().toLowerCase();
  if (type === 'image/svg+xml') return readDataUrl(retype(file, type));
  return URL.createObjectURL(
    inertType.test(type) ? file : retype(file, 'application/octet-stream')
  );
};

const retype = (file: Blob, type: string) => file.slice(0, file.size, type);

const readDataUrl = (file: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** The same for an SVG picture that is already at hand as text. */
export const createSvgUrl = (svg: string) =>
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(svg.replace(/\p{Surrogate}/gu, '\uFFFD'));
