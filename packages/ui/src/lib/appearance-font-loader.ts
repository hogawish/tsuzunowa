// Noto Serif JP is split into over a hundred files by character range, and the
// browser asks for a file only once text on the page needs it. Switching the
// page over first therefore fetched them all behind the user, and laid the
// whole page out again each time some of them arrived. Fetching them first,
// while the page keeps the font it has, leaves one layout at the end.
const INTRODUCTION_FAMILIES = ['Noto Serif JP Variable', 'Fraunces Variable'];

// A slow or missing file must not keep the choice from taking effect. The
// stylesheet names device fonts to fall back on, and late files still swap in.
export const FONT_LOAD_LIMIT_MS = 10_000;

const listeners = new Set<() => void>();
let loads = 0;

const changeLoads = (by: number) => {
  loads += by;
  for (const listener of listeners) listener();
};

export const subscribeToFontLoading = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const isFontLoading = () => loads > 0;

// Calls `apply` once the files for the text now on the page have arrived, have
// failed, or have taken too long. Returns a function that abandons the wait.
export const whenIntroductionFontReady = (apply: () => void): (() => void) => {
  const fonts = document.fonts;
  if (!fonts?.load) {
    apply();
    return () => {};
  }

  let waiting = true;
  changeLoads(1);
  const stop = () => {
    if (!waiting) return false;
    waiting = false;
    clearTimeout(timer);
    changeLoads(-1);
    return true;
  };
  const finish = () => {
    if (stop()) apply();
  };
  const timer = setTimeout(finish, FONT_LOAD_LIMIT_MS);

  const characters = [...new Set(document.body.textContent)].join('');
  void Promise.allSettled(
    INTRODUCTION_FAMILIES.map((family) =>
      fonts.load(`1em "${family}"`, characters)
    )
  ).then(finish);

  return () => {
    stop();
  };
};
