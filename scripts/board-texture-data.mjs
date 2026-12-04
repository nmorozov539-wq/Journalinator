// Original source dimensions and prepared geometry used by the board compositor.
export const BOARD_TEXTURE_DATA = {
  "frame": { "referenceSize": 8192, "minScale": 0.08, "maxScale": 1.5 },
  "backingInset": 88,
  "woodInset": 0,
  "base": "modules/fvtt-journalinator/assets/boards/compact/",
  "revision": "wide-native-frame-seamless-04",
  "background": { "file": "board-bg-2k.webp", "sourceWidth": 2048, "sourceHeight": 2048,
    "width": 1536, "height": 1536, "overlap": 512 },
  "beam": {
    "x": 0,
    "y": 0,
    "width": 400,
    "height": 8012,
    "sourceStart": 8,
    "sourceLength": 7996,
    "hitWidth": 108,
    "file": "board-frame-native.webp"
  },
  "corner": {
    "x": 0,
    "y": 0,
    "width": 400,
    "height": 400,
    "armWidth": 108,
    "file": "board-corner-400.webp",
    "whiteMatte": true
  }
};
