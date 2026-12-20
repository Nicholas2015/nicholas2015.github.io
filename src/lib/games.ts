// The casual games under /play/. Kept as data so the index, the home page and each game page stay in sync.
export const GAMES = [
  {
    slug: 'tetris',
    name: '俄罗斯方块',
    tagline: '经典玩法：预览、暂存、影子落点，最高分存在本地',
  },
  {
    slug: '2048',
    name: '2048',
    tagline: '滑动合并相同的数字，凑出 2048',
  },
  {
    slug: 'minesweeper',
    name: '扫雷',
    tagline: '初级、中级、高级三档，第一下一定不会踩到雷',
  },
  {
    slug: 'snake',
    name: '贪吃蛇',
    tagline: '吃得越多跑得越快，撞墙或撞到自己就结束',
  },
] as const;

export type GameSlug = (typeof GAMES)[number]['slug'];
