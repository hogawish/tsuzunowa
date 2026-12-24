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
  '01jhzfpp9dnnnf5d62v51d92aeic', // Akaunting
  '01jhzfppa0r2f5wse990f8xfmwic', // Anki
  '01jhzfppbv7p6nnryj259k7a9dic', // Broadcom
  '01jhzfppcfygrr2fgqcn636px1ic', // Chia Network
  '01jhzfppd7t80t61nyv0bjah9eic', // Contentstack
  '01jhzfppdza8ysx40qxaywc45qic', // Deluge
  '01jhzfppea7kwy4vcy6s1nz6hpic', // Douban
  '01jhzfppebwfqex6adp69hw75dic', // Douban Read
  '01jhzfppfec0qcy5f4xan40jtzic', // FCC
  '01jhzfppfec0qcy5f4xan40jv1ic', // Fedora
  '01jhzfppfkfadgwh3wb3das654ic', // fish shell
  '01jhzfppfqh7031g3378mywch8ic', // Flux
  '01jhzfppg0dcrd43tvhyrn3py5ic', // freedesktop.org
  '01jhzfppgjvacjexfgr1y4t525ic', // GNU Emacs
  '01jhzfppgkmhp9wjzw3p5nw8gtic', // GNU Privacy Guard
  '01jhzfpph3d26w41vw371zw4taic', // Greasy Fork
  '01jhzfpphbdg4fk6m3myd69as1ic', // Harbor
  '01k3txycsxb944gxke4h94r06zic', // HedgeDoc
  '01jhzfppjt6kd36wpwsa2z0p1qic', // Kedro
  '01jhzfppjx3c87pfrrztyv6cmpic', // Keycloak
  '01jhzfppjywty8jhne5za6pz32ic', // KiCad
  '01jhzfppkczytm5wgxhw4gr7vsic', // Lemmy
  '01jhzfppma7x0snarbszahvakyic', // Mercurial
  '01jhzfppmp1wesqt1xn11462h0ic', // Monkeytype
  '01jhzfppmvcw5qp0hmmbsf2mz0ic', // MX Linux
  '01jhzfppppqn8f7ef3qbjdtvtmic', // Pleroma
  '01jhzfppqaxyek30gpvr18akadic', // Qase
  '01jhzfppqeg01d7vzc3enhstf2ic', // Quasar
  '01jhzfppqfxrcxf7x736wxgw69ic', // QuickLook
  '01jhzfppw3rr77vzzwjj8gkaw9ic', // Webex
  '01jhzfppw3rr77vzzwjj8gkawdic', // Weblate
  '01jhzfppw4cv9dbskszwc0vfcmic', // Webpack
  '01jhzfk46jx2f4a3ke9rrbwa2gic', // Vue.js (Remix Icon)
  '01jhzfk42xf4cynxtwqyebq9vfic', // Douban (Remix Icon)
]);

export const isRemovedIcon = (id: string) => removedIconIds.has(id);
