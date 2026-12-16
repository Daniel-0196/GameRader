// Cross-game catalog & genre profiles for SkyEngine autonomous play & reporting.
// Independent from legacy phone-catalog.mjs so existing publish-gated tests stay intact.
export const SKY_GENRES = Object.freeze({
  merge2: Object.freeze({
    id: 'merge2',
    label: '二合',
    coreLabel: '合成',
    metaLabel: '订单/装扮Meta',
    stageActiveLabel: '棋盘推进',
    swipeMs: 480,
  }),
  match3: Object.freeze({
    id: 'match3',
    label: '三消',
    coreLabel: '消除',
    metaLabel: '城堡/活动Meta',
    stageActiveLabel: '闯关/Meta推进',
    swipeMs: 260,
  }),
  board_dice: Object.freeze({
    id: 'board_dice',
    label: '大富翁',
    coreLabel: '掷骰',
    metaLabel: '地标/拆家Meta',
    stageActiveLabel: '掷骰/地标推进',
    swipeMs: 320,
  }),
});

export const SKY_GAMES = Object.freeze([
  Object.freeze({ id: 'tasty', name: 'Tasty Travels', pkg: 'com.fatmerge.global', genre: 'merge2', primary: true }),
  Object.freeze({ id: 'foodstars', name: 'Foodstars', pkg: 'com.merge.game.foodstars', genre: 'merge2', primary: true }),
  Object.freeze({ id: 'flambe', name: 'Flambé', pkg: 'com.cola.game', genre: 'merge2', primary: true }),
  Object.freeze({ id: 'yumtopia', name: 'Yumtopia', pkg: 'com.merge.foodie.cooking.restaurant', genre: 'merge2', primary: true }),
  Object.freeze({ id: 'royalmatch', name: 'Royal Match', pkg: 'com.dreamgames.royalmatch', genre: 'match3', primary: true }),
  Object.freeze({ id: 'monopolygo', name: 'Monopoly GO!', pkg: 'com.scopely.monopolygo', genre: 'board_dice', primary: true }),
  Object.freeze({ id: 'gossip', name: 'Gossip Harbor', pkg: 'com.mergegames.gossipharbor', genre: 'merge2', primary: false }),
]);

export const SKY_PRIMARY_IDS = Object.freeze(SKY_GAMES.filter(g => g.primary).map(g => g.id));
export const SKY_GAME_MAP = new Map(SKY_GAMES.map(g => [g.id, g]));

export function skyGameById(id) {
  return SKY_GAME_MAP.get(id) || null;
}

export function skyGenreMeta(gameIdOrGenre) {
  const g = SKY_GAME_MAP.get(gameIdOrGenre);
  const genre = g?.genre || gameIdOrGenre;
  return SKY_GENRES[genre] || SKY_GENRES.merge2;
}
