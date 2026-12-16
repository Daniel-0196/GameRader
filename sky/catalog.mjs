// Cross-game catalog for SkyEngine autonomous play & installed-APK probing.
// Independent from legacy phone-catalog.mjs so existing publish-gated tests stay intact.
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
