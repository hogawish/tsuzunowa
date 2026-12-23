// Noto Serif JP is split into over a hundred files by character range, and the
// browser asks for a file only once text on the page needs it. Switching the
// page over first therefore fetched them all behind the user, and laid the
// whole page out again each time some of them arrived. Fetching them first,
// while the page keeps the font it has, leaves one layout at the end.
const INTRODUCTION_FAMILIES = ['Noto Serif JP Variable', 'Fraunces Variable'];

// A slow or missing file must not keep the choice from taking effect. The
// stylesheet names device fonts to fall back on, and late files still swap in.
export const FONT_LOAD_LIMIT_MS = 5_000;

const listeners = new Set<() => void>();
const loads = new Map<string, number>();

const changeLoads = (accountId: string, by: number) => {
  const next = (loads.get(accountId) ?? 0) + by;
  if (next) loads.set(accountId, next);
  else loads.delete(accountId);
  for (const listener of listeners) listener();
};

export const subscribeToFontLoading = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const isFontLoading = (accountId = '') => loads.has(accountId);

type FontRequest = {
  fonts: FontFaceSet;
  characters: Set<string>;
  ready: Promise<void>;
};
let pending: FontRequest | undefined;

// Hover and focus often happen together. On selection, check the current
// text again in case the page changed while the control was open.
function loadFonts(fonts: FontFaceSet) {
  const characters = new Set(document.body.textContent ?? '');
  const current = pending;
  if (
    current?.fonts === fonts &&
    [...characters].every((c) => current.characters.has(c))
  )
    return current.ready;

  const text = [...characters].join('');
  const ready = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, FONT_LOAD_LIMIT_MS);
    void Promise.allSettled(
      INTRODUCTION_FAMILIES.map(async (family) =>
        fonts.load(`1em "${family}"`, text)
      )
    ).then(() => {
      clearTimeout(timer);
      resolve();
    });
  }).finally(() => {
    if (pending?.ready === ready) pending = undefined;
  });
  pending = { fonts, characters, ready };
  return ready;
}

export const preloadIntroductionFont = () => {
  if (!document.fonts?.load || pending?.fonts === document.fonts) return;
  void loadFonts(document.fonts);
};

// Calls `apply` once the files for the text now on the page have arrived, have
// failed, or have taken too long. Returns a function that abandons the wait.
export const whenIntroductionFontReady = (
  apply: () => void,
  accountId = ''
): (() => void) => {
  const fonts = document.fonts;
  if (!fonts?.load) {
    apply();
    return () => {};
  }

  let waiting = true;
  changeLoads(accountId, 1);
  const stop = () => {
    if (!waiting) return false;
    waiting = false;
    changeLoads(accountId, -1);
    return true;
  };
  const finish = () => {
    if (stop()) apply();
  };
  void loadFonts(fonts).then(finish);

  return () => {
    stop();
  };
};
