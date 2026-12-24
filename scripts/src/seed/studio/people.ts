import type { FakerAccount } from '../types';

const person = (key: string, name: string): FakerAccount & { key: string } => ({
  key,
  name,
  email: `${key}@example.com`,
  password: `sample-${key}`,
});

/** Everybody here is made up. The first one owns the workspace. */
export const people = [
  person('tsumugi', '春野 つむぎ'),
  person('aoi', '夏目 あおい'),
  person('minoru', '秋山 みのる'),
  person('shizuku', '青木 しずく'),
  person('kakeru', '東 かける'),
  person('hinata', '西田 ひなた'),
  person('sora', '南 そら'),
  person('izumi', '小川 いずみ'),
  person('ren', '月島 れん'),
  person('hikaru', '星野 ひかる'),
  person('itsuki', '風間 いつき'),
  person('kodama', '森 こだま'),
];
