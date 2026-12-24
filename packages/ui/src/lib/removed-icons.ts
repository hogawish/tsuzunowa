// Brand icons that are no longer bundled. Pages may still refer to them, and
// show the default icon of their type instead.
const removedIconIds = new Set([
  '01jhzfppcszr0mcb2tnh48dxr1ic', // CocoaPods
  '01jhzfppg6wrhqkv0k4d294vtqic', // GameBanana
  '01jhzfppjkp88vmxb43pd5fdmcic', // JPEG
  '01jhzfppkdcavzwm1ty1texmdaic', // Let's Encrypt
  '01jhzfppmhmtff79nf0qx71ztcic', // Misskey
  '01k3txyd9c2cjr02cd9r01ra2nic', // NodeBB
  '01jhzfppq81psfa6rvp6tng4c3ic', // PyCQA
  '01jhzfppr3rt2bymt2dfxjd860ic', // Robot Framework
  '01jhzfppr9f5c6hwzrjc3fcfc9ic', // RuboCop
  '01jhzfpprgsbrpzb1a70x2aspnic', // Sass
  '01jhzfpps4b3zv3hnn838fwatkic', // Slint
  '01jhzfppt9f6pfh1pje8hh3hjzic', // Tauri
  '01jhzfppvwycfk20ghg42b8kcyic', // Vue.js
]);

export const isRemovedIcon = (id: string) => removedIconIds.has(id);
