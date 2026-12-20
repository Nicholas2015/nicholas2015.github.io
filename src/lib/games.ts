// The casual games under /play/. Kept as data so the index and each game page stay in sync.
export const GAMES = [
  {
    slug: 'tetris',
    name: '俄罗斯方块',
    tagline: '经典玩法：预览、暂存、影子落点，最高分存在本地',
  },
] as const;

export type GameSlug = (typeof GAMES)[number]['slug'];
