import { SUITS } from './game-engine.js';
import { chooseEliteMove, ELITE_KEYS } from './ai-elite.js';

// AI 엔진 — star1~star5 는 카드 점수, star6 은 카드 세기, star7 · star8 은 공개 정보에 맞는 판을 뽑아 끝까지 두어 봄(ai-elite.js)
// AI 난이도 20단계(lv1~lv20, 11-27) — 수마다 정한 몫으로 엔진을 골라 세기가 고르게 오르게 한다. 어느 단계든 상대 손패 · 덱 내용은 보지 않는다.
// base = 기본 엔진 · up = 섞는 센 엔진 · mix = up 을 쓰는 몫 · slip = 쉬운 수(SLIP_ENGINE = 8단계 엔진)를 두는 몫, 나머지는 base.
// 12-03 선생님 「난이도가 너무 높아」 → 9~20단계를 낮춰 다시 폄(1~8단계는 그대로):
// 가장 센 20단계가 옛 15단계(star7)쯤이 되게 star8 은 단계에서 빼고, 13~20단계는 열 수에 한 수를 쉬운 수로 둔다(사람처럼 가끔 실수)
export const SLIP_ENGINE = 'star5';
export const AI_LEVELS = Object.freeze([
  { level: 1, base: 'star1', summary: '낼 수 있는 카드 중 아무거나' },
  { level: 2, base: 'star2', summary: '점수 높은 절반 중 아무거나' },
  { level: 3, base: 'star3', summary: '점수 상위 3장 중 고름' },
  { level: 4, base: 'star3', up: 'star4', mix: 1 / 2, summary: '3성과 4성 반반' },
  { level: 5, base: 'star4', summary: '다음 수까지 보는 점수 · 상위 2장' },
  { level: 6, base: 'star4', up: 'star5', mix: 1 / 3, summary: '4성에 5성 1/3' },
  { level: 7, base: 'star4', up: 'star5', mix: 2 / 3, summary: '4성에 5성 2/3' },
  { level: 8, base: 'star5', summary: '한 수 앞 점수 · 가끔 차선' },
  { level: 9, base: 'star5', up: 'star6', mix: 0.2, summary: '5성 수에 카드 세기(6성) 20%' },
  { level: 10, base: 'star5', up: 'star6', mix: 0.4, summary: '카드 세기 40%' },
  { level: 11, base: 'star5', up: 'star6', mix: 0.6, summary: '카드 세기 60%' },
  { level: 12, base: 'star5', up: 'star6', mix: 0.8, summary: '카드 세기 80%' },
  { level: 13, base: 'star6', up: 'star7', mix: 0.1, slip: 0.1, summary: '쉬운 수 10% · 끝까지 두어 보기(7성) 10% · 나머지 카드 세기' },
  { level: 14, base: 'star6', up: 'star7', mix: 0.2, slip: 0.1, summary: '쉬운 수 10% · 끝까지 두어 보기 20%' },
  { level: 15, base: 'star6', up: 'star7', mix: 0.3, slip: 0.1, summary: '쉬운 수 10% · 끝까지 두어 보기 30%' },
  { level: 16, base: 'star6', up: 'star7', mix: 0.4, slip: 0.1, summary: '쉬운 수 10% · 끝까지 두어 보기 40%' },
  { level: 17, base: 'star6', up: 'star7', mix: 0.5, slip: 0.1, summary: '쉬운 수 10% · 끝까지 두어 보기 50%' },
  { level: 18, base: 'star6', up: 'star7', mix: 0.6, slip: 0.1, summary: '쉬운 수 10% · 끝까지 두어 보기 60%' },
  { level: 19, base: 'star6', up: 'star7', mix: 0.75, slip: 0.1, summary: '쉬운 수 10% · 끝까지 두어 보기 75%' },
  { level: 20, base: 'star7', slip: 0.1, summary: '쉬운 수 10% · 끝까지 두어 보기 90%(옛 15단계쯤)' },
].map((plan) => Object.freeze(plan)));

// 이번 수에 쓸 엔진 — 단계 키(lv1~lv20)는 위 표로(난수 하나: 쉬운 수 → 센 엔진 → 기본 차례), 옛 키(star1~star8 · easy · normal · hard)는 그대로
export function engineFor(difficulty, random = Math.random) {
  const match = /^lv(\d{1,2})$/.exec(String(difficulty));
  if (!match) return difficulty;
  const plan = AI_LEVELS[Math.min(AI_LEVELS.length, Math.max(1, Number(match[1]))) - 1];
  const roll = random();
  const slip = plan.slip || 0;
  if (roll < slip) return SLIP_ENGINE;
  return plan.up && roll < slip + plan.mix ? plan.up : plan.base;
}

export function chooseAiMove(game, difficulty = 'normal', random = Math.random) {
  const engine = engineFor(difficulty, random);
  if (ELITE_KEYS.includes(engine)) return chooseEliteMove(game, engine, random);
  const player = 1;
  const playable = game.playableCards(player);
  if (playable.length === 0) return { type: 'draw' };

  const tier = difficultyTier(engine);
  let card;
  if (tier === 1) {
    card = playable[Math.floor(random() * playable.length)];
  } else {
    const scored = playable.map((candidate) => ({
      card: candidate,
      score: scoreCard(candidate, game, tier, player),
    }));
    scored.sort((a, b) => b.score - a.score);
    const choicePool = tier === 2
      ? scored.slice(0, Math.max(1, Math.ceil(scored.length / 2)))
      : scored.slice(0, Math.min(tier === 3 ? 3 : 2, scored.length));
    const weights = tier === 2
      ? choicePool.map(() => 1)
      : tier === 3 ? [55, 30, 15]
        : tier === 4 ? [72, 28]
          : [88, 12];
    card = weightedChoice(choicePool, weights, random).card;
  }

  return {
    type: 'play',
    cardId: card.id,
    chosenSuit: card.rank === '7' ? chooseSuit(game.hands[player], card.id) : null,
  };
}

function difficultyTier(difficulty) {
  if (/^star[1-5]$/.test(difficulty)) return Number(difficulty.at(-1));
  return difficulty === 'easy' ? 1 : difficulty === 'hard' ? 4 : 3;
}

function weightedChoice(items, weights, random) {
  const usableWeights = items.map((_, index) => weights[index] ?? 1);
  const total = usableWeights.reduce((sum, value) => sum + value, 0);
  let cursor = random() * total;
  for (let index = 0; index < items.length; index += 1) {
    cursor -= usableWeights[index];
    if (cursor < 0) return items[index];
  }
  return items.at(-1);
}

function scoreCard(card, game, tier, player) {
  const handAfter = game.hands[player].filter((item) => item.id !== card.id);
  const opponentCount = game.hands[0].length;
  const suitStrength = handAfter.filter((item) => item.suit === card.suit).length;
  let score = suitStrength * 2;

  if (card.rank === '2') score += opponentCount <= 3 ? 14 : 8;
  if (card.rank === 'A') score += opponentCount <= 3 ? 16 : 9;
  if (card.rank === 'JOKER') score += opponentCount <= 3 ? 24 : 12;
  if (card.rank === 'J') score += opponentCount <= 3 ? 12 : 6;
  if (card.rank === '7') score += handAfter.length <= 2 ? 9 : 3;
  if (game.attackCount > 0) score += card.rank === 'JOKER' ? 8 : card.rank === 'A' ? 4 : 2;

  if (tier >= 4) {
    const nextSuit = card.rank === '7' ? chooseSuit(handAfter) : card.rank === 'JOKER' ? game.activeSuit : card.suit;
    const futureMatches = handAfter.filter((item) => item.rank === 'JOKER' || item.suit === nextSuit || item.rank === card.rank).length;
    score += futureMatches * 3;
    if (handAfter.length === 1 && canFollow(handAfter[0], card, nextSuit)) score += 18;
    if (opponentCount === 1 && ['2', 'A', 'JOKER', 'J'].includes(card.rank)) score += 15;
    if (opponentCount > 4 && ['2', 'A', 'JOKER'].includes(card.rank)) score -= 4;
  }

  if (tier >= 5) {
    const sameRank = handAfter.filter((item) => item.rank === card.rank).length;
    const safeSuitCards = handAfter.filter((item) => item.suit === card.suit || item.rank === 'JOKER').length;
    score += sameRank * 2 + safeSuitCards;
    if (handAfter.length <= 2 && card.rank === '7') score += 5;
  }

  return score;
}

function canFollow(card, previous, activeSuit) {
  if (card.rank === 'JOKER') return true;
  if (previous.rank === '7') return card.suit === activeSuit || card.rank === '7';
  if (previous.rank === 'JOKER') return card.suit === activeSuit;
  return card.suit === activeSuit || card.rank === previous.rank;
}

export function chooseSuit(hand, excludedCardId = null) {
  const counts = Object.fromEntries(SUITS.map((suit) => [suit, 0]));
  hand.forEach((card) => {
    if (card.id !== excludedCardId) counts[card.suit] += 1;
  });
  return SUITS.reduce((best, suit) => counts[suit] > counts[best] ? suit : best, SUITS[0]);
}
