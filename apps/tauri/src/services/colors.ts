/** The colors for a light and for a dark theme. */
type Pair = [string, string];

/** What a person can choose from, to tell device and server apart. */
export type Colors = {
  chosen: string;
  all: { id: string; name: string; device: Pair; server: Pair }[];
};

/** Gives them to the styles of this page. */
export const showColors = ({ chosen, all }: Colors) => {
  const { device, server } = all.find(({ id }) => id === chosen) ?? all[0]!;
  const { style } = document.documentElement;
  for (const [name, [light, dark]] of Object.entries({ device, server })) {
    style.setProperty(`--${name}-mark-light`, light);
    style.setProperty(`--${name}-mark-dark`, dark);
  }
};
