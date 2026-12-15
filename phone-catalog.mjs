// Only fixed identifiers. No game name or package from OCR or remote data.
// This list is independent of the public store feed and the daily service.
const titles = [
  ['gossip','Gossip Harbor','com.mergegames.gossipharbor','story-orders'],
  ['tasty','Tasty Travels','com.fatmerge.global','food-orders'],
  ['travel','Travel Town','io.randomco.travel','generators'],
  ['yumtopia','Yumtopia','com.merge.foodie.cooking.restaurant','tutorial'],
  ['flambe','Flambé','com.cola.game','cooking'],
  ['seaside','Seaside Escape','com.gamedots.seasideescape','story-orders'],
  ['mansion','Merge Mansion','com.everywear.game5','long-chains'],
  ['cooking','Merge Cooking','com.merge.cooking.theme.restaurant.food','processing'],
  ['mystery','Mystery Town','com.cedargames.mysterytown','clues'],
  ['foodstars','Foodstars','com.merge.game.foodstars','cooking'],
];
export const phoneGames = Object.freeze(titles.map(([id,name,pkg,focus])=>Object.freeze({id,name,pkg,focus})));
export const phoneIds = Object.freeze(phoneGames.map(g=>g.id));
// Explicitly selected for the current device. The rest are comparison titles only.
export const selectedIds=Object.freeze(['gossip','tasty','travel','foodstars']);
export const selectedGames=Object.freeze(selectedIds.map(id=>phoneGames.find(g=>g.id===id)));
