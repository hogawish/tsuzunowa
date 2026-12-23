// Noto Serif JP is split into over a hundred files by character range, and the
// browser asks for a file only once text on the page needs it. Switching the
// page over first therefore fetched them all behind the user, and laid the
// whole page out again each time some of them arrived. Fetching them first,
// while the page keeps the font it has, leaves one layout at the end.
const INTRODUCTION_FAMILIES = ['Noto Serif JP Variable', 'Fraunces Variable'];

// A slow or missing file must not keep the choice from taking effect. The
// stylesheet names device fonts to fall back on, and late files still swap in.
export const FONT_LOAD_LIMIT_MS = 5_000;

// Only the files for the characters now on the page: ordinary Japanese text
// needs fewer than half of them. Files already here are not fetched again.
const loadIntroductionFont = (fonts: FontFaceSet) => {
  const characters = [...new Set(document.body.textContent)].join('');
  return Promise.allSettled(
    INTRODUCTION_FAMILIES.map((family) =>
      fonts.load(`1em "${family}"`, characters)
    )
  );
};

// Starts the download when the reader reaches for the font control, so that it
// is under way, and often over, by the time they choose. Nobody else pays.
export const preloadIntroductionFont = () => {
  if (!document.fonts?.load) return;
  void loadIntroductionFont(document.fonts);
};

// Calls `apply` once the files for the text now on the page have arrived, have
// failed, or have taken too long. Returns a function that abandons the wait.
export const whenIntroductionFontReady = (apply: () => void): (() => void) => {
  const fonts = document.fonts;
  if (!fonts?.load) {
    apply();
    return () => {};
  }

  let waiting = true;
  const stop = () => {
    waiting = false;
    clearTimeout(timer);
  };
  const finish = () => {
    if (!waiting) return;
    stop();
    apply();
  };
  const timer = setTimeout(finish, FONT_LOAD_LIMIT_MS);
  void loadIntroductionFont(fonts).then(finish);

  return stop;
};
