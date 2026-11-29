// 친구와 대전 — 방 만들기 · 코드로 들어가기 · 대기실 · 주사위 · 게임판(AI 대전과 같은 판) · 재대결
import gsap from 'gsap';
import { h, formatNumber, wait, josa } from './dom.js';
import { MultiplayerClient } from '../net/multiplayer.js';
import { getSeatView, isMyTurn, normalizeRoomCode, validateNickname, validateRoomCode } from '../net/multiplayer-helpers.js';
import { isSupabaseConfigured } from '../net/config.js';
import { claimRewardBox, friendWinReward, loadPlayerProfile, playerStarsForPoints, recordMatchResult } from '../core/rating.js';
import { rankForPoints } from '../core/rank.js';
import { rollRewardBoxes, veteranBonus } from '../core/reward-box.js';
import { applyMissionEvents, missionEventsForCard, mergeUnlockedItems } from '../core/missions.js';
import { cosmeticById, DEFAULT_EQUIPPED } from '../core/cosmetics.js';
import { onlineLook } from '../data/characters.js';
import { cut } from '../data/assets.js';
import { createTable } from './table.js';
import { createFx, preloadEffect } from './fx.js';
import { createDirector } from './director.js';
import { applyEquipped, backVars, lookFor } from './look-apply.js';
import { mountToys } from './toys.js';
import { pickSuit, playHint, blockedReason } from './play-ui.js';
import { showResult } from './result.js';
import { openRewardBoxes } from './reward-boxes.js';
import { rankBadge, showRankUp } from './rank.js';
import { setMusicScene } from './music.js';
import { confirmModal, toast } from './modal.js';
import { stickerPicker, showSticker, showSay } from './reactions.js';
import { createChat } from './chat.js';
import { rollDie } from './intro.js';
import { settings } from './settings.js';
import { play } from './sound.js';

const ERRORS = {
  ROOM_NOT_FOUND: '방을 찾지 못했어요. 코드를 다시 확인해 주세요.',
  ROOM_FULL: '이미 두 명이 들어간 방이에요.',
  STALE_VERSION: '판이 바뀌었어요. 한 번 더 눌러 주세요.',
  NOT_YOUR_TURN: '지금은 상대 차례예요.',
  MUST_DEFEND_JOKER: '조커 공격은 조커로만 막을 수 있어요.',
  MUST_DEFEND_ATTACK: '2나 A, 조커로 막거나 덱을 눌러 받아요.',
  CARD_NOT_PLAYABLE: '같은 무늬나 같은 숫자를 내요.',
  SUPABASE_NOT_CONFIGURED: '온라인 서버 설정이 없어요.',
  EMOTE_RATE_LIMIT: '반응은 잠깐 쉬었다가 다시 보내 주세요.',
  EMOTE_NOT_AVAILABLE: '게임을 시작한 뒤에 반응을 보낼 수 있어요.',
  CHAT_RATE_LIMIT: '조금 천천히 보내 주세요.',
  CHAT_EMPTY: '보낼 말을 적어 주세요.',
  WAITING_FOR_GUEST: '친구가 들어온 뒤에 할 수 있어요.',
};
const friendly = (message = '') => {
  if (/Failed to fetch|NetworkError|ERR_|network/i.test(message)) return '온라인 서버에 닿지 못했어요. 인터넷 연결을 확인하고 다시 해 주세요.';
  return Object.entries(ERRORS).find(([key]) => message.includes(key))?.[1] || '잠시 문제가 생겼어요. 다시 해 주세요.';
};
const ACTIVE_ROOM_KEY = 'onecard-active-room-v1';
const hasActiveRoom = () => { try { return Boolean(JSON.parse(localStorage.getItem(ACTIVE_ROOM_KEY) || 'null')?.roomId); } catch { return false; } };

// 상대 모습 — 상대가 장착한 캐릭터(11-29 SQL 을 넣은 서버가 알려 줌). 모르는 캐릭터이거나 SQL 전이면 예전처럼 닉네임으로 정한 모습
// (11-29 선생님 「상대방이 보는 내 캐릭터와 실제 내 캐릭터가 다름」 — 서버가 캐릭터를 몰라 늘 닉네임으로 골랐다)
function lookOf(player) {
  const look = onlineLook(player?.nickname || '');
  const item = cosmeticById(player?.avatar);
  return item?.slot === 'avatar' && item.portrait ? { ...look, portrait: item.portrait } : look;
}

function isPlayableOnline(card, view) {
  if (view.attackCount > 0) return view.topCard.rank === 'JOKER' ? card.rank === 'JOKER' : ['2', 'A', 'JOKER'].includes(card.rank);
  if (view.freePlay) return true;
  return card.rank === 'JOKER' || card.suit === view.activeSuit || card.rank === view.topCard.rank;
}

export function startOnline({ host, onExit, openRules }) {
  const profile = loadPlayerProfile();
  const avatar = cosmeticById(profile.equipped.avatar) || cosmeticById(DEFAULT_EQUIPPED.avatar);
  let applied = null;
  let table = null;
  let fx = null;
  let toys = null;
  let director = createDirector();
  let busy = false;
  let pendingPlay = null;
  let lastEventId = null;
  let resultKey = '';
  let resultPanel = null;
  let finale = null; // 승리 · 패배 장면 — 판을 걷을 때 계속 도는 움직임까지 걷는다
  let stickerPanel = null;
  let diceOverlay = null;
  let presence = { host: true, guest: true };
  let closed = false; // 방을 나간 뒤 늦게 도착한 판은 그리지 않는다(로비 위에 판이 다시 그려지거나 결과가 기록되지 않게)
  let chat = null; // 채팅 칸 하나 — 대기실 · 채팅 창으로 옮겨 붙인다(11-29 SQL 을 넣은 서버에서만 만든다)
  let chatDock = null; // 게임판 채팅 자리 — 채팅 단추 아래 최근 세 마디, 누르면 그 자리에서 펴진다(판마다 새 게임판에 옮겨 붙임)
  let unread = 0;
  let roomGone = false; // 방장이 나가 서버가 방을 지움
  let opponentLeft = false; // 게임 중에 상대가 나감(이번 판 결과 판까지)

  const client = new MultiplayerClient({
    onView: (view) => { if (!closed) director.run(() => applyView(view)); },
    onConnection: (state) => renderConnection(state),
    onEmote: (event) => handleEmote(event),
    onChat: (message) => showChat(message),
    onPresence: (next) => { presence = next; renderPresence(); },
    // 방이 없어짐 — 판 연출 · 상자 고르기가 끝난 뒤에 알린다(판 받기와 같은 순서표)
    onGone: () => { if (!closed) director.run(() => handleGone()); },
  });

  // ── 들어가기 화면
  const pill = h('span.conn-pill', {}, '연결 중');
  const nickname = h('input.text-input', { maxlength: '12', placeholder: '닉네임 2~12자', value: settings.get().nickname || '', 'aria-label': '닉네임' });
  const codeInput = h('input.text-input.code-input', { maxlength: '6', placeholder: '방 코드 6자리', autocomplete: 'off', 'aria-label': '방 코드', onInput: (event) => { event.currentTarget.value = normalizeRoomCode(event.currentTarget.value); } });
  const entryError = h('p.form-error', { role: 'alert' }, '');
  const createButton = h('button.btn.primary', { type: 'button', disabled: true, onClick: () => enter('create') }, '방 만들기');
  const joinButton = h('button.btn.ghost', { type: 'button', disabled: true, onClick: () => enter('join') }, '들어가기');
  const entry = h('section.online-entry', { 'aria-label': '친구와 대전' },
    h('header.page-top', {},
      h('button.icon-btn', { type: 'button', 'aria-label': '로비로', onClick: () => exit(), html: '<svg viewBox="0 0 24 24"><path d="M14.5 5 8 12l6.5 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>' }),
      h('h1.page-title', {}, '친구와 대전'), pill),
    h('div.entry-body', {},
      h('div.entry-card', {},
        h('img.entry-art', { src: cut(avatar.portrait), alt: '' }),
        h('label.field', {}, h('span', {}, '닉네임'), nickname),
        h('div.entry-split', {},
          h('section.entry-col', {}, h('b', {}, '방을 만들어요'), h('small', {}, '코드를 친구에게 알려 주세요'), createButton),
          h('section.entry-col', {}, h('b', {}, '코드로 들어가요'), codeInput, joinButton)),
        entryError)));
  host.replaceChildren(entry);

  // 들어가던 방이 있을 때만 바로 잇는다. 아니면 방을 만들거나 들어갈 때 로그인한다(구경만 하면 서버에 익명 계정을 만들지 않게)
  if (!isSupabaseConfigured()) {
    entryError.textContent = ERRORS.SUPABASE_NOT_CONFIGURED;
  } else if (hasActiveRoom()) {
    client.connect()
      .then(() => client.restoreRoom(profile.points, profile.equipped.cardBack, avatar.id))
      .catch((error) => { entryError.textContent = friendly(error.message); renderConnection('reconnecting'); })
      .finally(() => { createButton.disabled = false; joinButton.disabled = false; });
  } else {
    createButton.disabled = false;
    joinButton.disabled = false;
    renderConnection('ready');
  }

  async function enter(mode) {
    if (busy) return;
    let name;
    let code;
    try {
      name = validateNickname(nickname.value);
      code = mode === 'join' ? validateRoomCode(codeInput.value) : null;
    } catch (error) { entryError.textContent = error.message; play('error'); return; }
    settings.set({ nickname: name });
    busy = true;
    entryError.textContent = '';
    try {
      await client.connect();
      if (mode === 'create') await client.createRoom(name, profile.points, profile.equipped.cardBack, avatar.id);
      else await client.joinRoom(code, name, profile.points, profile.equipped.cardBack, avatar.id);
      play('confirm');
    } catch (error) {
      entryError.textContent = friendly(error.message);
      play('error');
    } finally { busy = false; }
  }

  function renderConnection(state) {
    pill.textContent = { live: '실시간 연결됨', connected: '서버 연결됨', reconnecting: '다시 잇는 중', ready: '방을 만들거나 들어가요' }[state] || '연결 중';
    pill.dataset.state = state;
  }

  // ── 대기실
  let roomEl = null;
  let roomMain = null;
  function renderRoom(view) {
    const { mine, opponent } = getSeatView(view);
    // 단계 그림 · 점수 · 준비를 줄마다 따로 — 한 줄에 넣었더니 휴대폰에서 줄이 꺾이고, 그림이 캐릭터 그림 크기(84px)로 커져 칸 밖으로 넘쳤다(11-27)
    const seat = (player, label, me) => h(`div.seat${player?.ready ? '.is-ready' : ''}${me ? '.is-me' : ''}`, {},
      h('img.seat-art', { src: cut(me ? avatar.portrait : lookOf(player).portrait), alt: '' }),
      h('b.seat-name', {}, player?.nickname || '친구를 기다리는 중'),
      ...(player
        ? [h('span.seat-rank', {}, rankBadge(player.rating || 0)), h('small', {}, `${formatNumber(player.rating || 0)}점`), h('span.seat-state', {}, player.ready ? '준비 완료' : '준비 전')]
        : [h('small', {}, '방 코드를 알려 주세요')]),
      h('span.seat-label', {}, label));
    const readyButton = h('button.btn.primary', { type: 'button', disabled: !opponent, onClick: () => run(() => client.setReady()) }, mine?.ready ? '준비 취소' : opponent ? '준비 완료' : '친구를 기다려요');
    // 판이 올 때마다 바뀌는 칸(코드 · 자리 · 전적 · 준비)만 다시 그린다 — 채팅 칸은 그대로 두어 쓰던 글이 날아가지 않게(11-29)
    const main = h('div.room-main', {},
      h('button.room-code', { type: 'button', 'aria-label': `방 코드 ${view.code}, 눌러서 복사`, onClick: (event) => copyCode(view.code, event.currentTarget) }, ...view.code.split('').map((char) => h('b', {}, char)), h('small', {}, '눌러서 복사')),
      h('div.seats', {}, seat(view.host, '방장', view.mySeat === 0), h('b.seats-vs', {}, 'VS'), seat(view.guest, '손님', view.mySeat === 1)),
      h('p.room-score', {}, `이 방 전적 ${view.host?.wins ?? 0} : ${view.guest?.wins ?? 0}`),
      readyButton);
    if (roomEl) roomMain.replaceWith(main);
    else {
      roomEl = h('section.room', { 'aria-label': '대기실' },
        h('header.page-top', {},
          h('button.icon-btn', { type: 'button', 'aria-label': '방 나가기', onClick: () => leave(), html: '<svg viewBox="0 0 24 24"><path d="M14.5 5 8 12l6.5 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>' }),
          h('h1.page-title', {}, '대기실'), pill),
        h('div.room-body', {}, main));
      host.replaceChildren(roomEl);
    }
    roomMain = main;
    // 채팅은 친구가 들어와 있을 때만
    const body = roomEl.querySelector('.room-body');
    if (chat && opponent) {
      if (chat.el.parentElement !== body) { body.append(chat.el); chat.scrollEnd(); }
    } else if (chat?.el.parentElement === body) chat.el.remove();
  }

  async function copyCode(code, anchor) {
    try { await navigator.clipboard.writeText(code); toast('방 코드를 복사했어요', { anchor, tone: 'good' }); } catch { toast(`방 코드 ${code}`, { anchor }); }
  }

  async function run(action) {
    if (busy) return null;
    busy = true;
    try { return await action(); } catch (error) { toast(friendly(error.message), { tone: 'warn' }); play('error'); return null; } finally { busy = false; }
  }

  // ── 게임판
  function ensureTable(view) {
    if (table) return;
    roomEl = null;
    table = createTable({
      mode: 'online',
      onPlay: (id, { blocked }) => (blocked ? toast(blockedReason(applied), { anchor: table.hand }) : submitPlay(id)),
      onDraw: () => submitDraw(),
      onPileTap: () => {},
      onExit: () => leave(),
      onRules: () => openRules?.(),
      onEmoteToggle: () => toggleStickers(),
    });
    const looks = applyEquipped(table.root, profile.equipped, { propsEl: table.sceneProps });
    fx = createFx({ layer: table.fxLayer, root: table.root, director });
    preloadEffect(looks.effect); // table.looks 는 몇 줄 아래에서야 채워진다 — 11-24 부터 여기서 멈춰 친구와 대전이 주사위 뒤 빈 화면이었다(11-25)
    host.replaceChildren(table.root);
    toys = mountToys({ layer: table.toysLayer, equipped: profile.equipped, fx });
    table.looks = looks;
    table.root.addEventListener('pointerdown', (event) => { if (event.target.closest('.fx-layer') && director.busy()) director.skip(); });
    const { opponent } = getSeatView(view);
    const look = lookOf(opponent);
    table.setRival({ name: opponent?.nickname || '상대', rankPoints: opponent?.rating || 0, color: look.color, portrait: look.portrait, status: '' });
    table.setMe({ name: getSeatView(view).mine?.nickname || '나', portrait: avatar.portrait, points: profile.points, color: '#f2b544' });
    labelChatToggle();
    mountChatDock();
  }

  function syncTable(view) {
    const { mine, opponent } = getSeatView(view);
    const myTurn = isMyTurn(view);
    table.setMatch({ title: `${mine?.nickname || '나'} 대 ${opponent?.nickname || '상대'}`, sub: `이 방 ${view.host?.wins ?? 0} : ${view.guest?.wins ?? 0}`, bonus: (view.bonusMultiplier || 1) > 1 });
    Object.entries(backVars(lookFor(opponent?.cardBack || 'back-classic'))).forEach(([key, value]) => table.rivalZone.style.setProperty(key, value));
    table.setTurn(view.status === 'playing' ? (myTurn ? 'me' : 'rival') : '');
    table.setDeckCount(view.drawCount);
    table.setAttack(view.attackCount, view.topCard?.rank === 'JOKER' && view.attackCount > 0);
    table.setActiveSuit(['7', 'JOKER'].includes(view.topCard?.rank) ? view.activeSuit : null);
    table.setRivalCount(opponent?.count ?? 0, { animate: false });
    table.syncHand(view.myHand || [], { animate: true });
    table.setMyCount((view.myHand || []).length);
    table.setTop(view.topCard);
    table.setHint(view.topCard ? playHint({ attackCount: view.attackCount, topCard: view.topCard, freePlay: view.freePlay, activeSuit: view.activeSuit, requestedSuit: view.topCard.rank === '7' ? view.activeSuit : null, myTurn, beginner: profile.games < 3 }) : '');
    table.setMeStatus(myTurn ? '내 차례' : '');
    table.setRivalStatus(view.status === 'playing' && !myTurn ? '고르는 중' : '');
    const playable = myTurn ? (view.myHand || []).filter((card) => isPlayableOnline(card, view)).map((card) => card.id) : [];
    table.setPlayable(playable, myTurn && !busy);
    table.setDeckEnabled(myTurn && !busy);
    renderPresence();
  }

  function renderPresence() {
    if (!table || !applied) return;
    const opponentConnected = applied.mySeat === 0 ? presence.guest : presence.host;
    if (!opponentConnected) table.setRivalStatus('연결이 잠시 끊겼어요');
  }

  async function submitPlay(cardId) {
    if (busy || !applied || !isMyTurn(applied)) return;
    const card = applied.myHand.find((item) => item.id === cardId);
    if (!card) return;
    let suit = null;
    if (card.rank === '7' && applied.myHand.length === 1) suit = card.suit; // 마지막 한 장 — 이 카드로 이기므로 무늬를 묻지 않는다(서버는 7에 무늬가 있어야 받아 줌)
    else if (card.rank === '7') {
      suit = await pickSuit({ host: table.root, hand: applied.myHand.filter((item) => item.id !== cardId) });
      if (!suit) return;
    }
    busy = true;
    table.setPlayable([], false);
    table.setDeckEnabled(false);
    pendingPlay = cardId;
    const flying = table.flyMine(cardId, card);
    try {
      await client.playCard(cardId, suit);
    } catch (error) {
      pendingPlay = null;
      toast(friendly(error.message), { tone: 'warn' });
      play('error');
      await flying;
      busy = false;
      director.run(() => client.refresh());
      return;
    }
    await flying;
    busy = false;
  }

  async function submitDraw() {
    if (busy || !applied || !isMyTurn(applied)) return;
    busy = true;
    table.setDeckEnabled(false);
    try { await client.drawCards(); } catch (error) { toast(friendly(error.message), { tone: 'warn' }); play('error'); }
    busy = false;
  }

  // ── 서버 판 → 화면(차례대로)
  async function applyView(view) {
    if (closed) return undefined;
    const previous = applied;
    applied = view;
    ensureChat(view);
    if (view.status === 'waiting') {
      // 결과 판을 보는 동안 상대가 나감(손님이 나가면 방이 대기실로 돌아간다) — 판을 걷지 않고 판에 알린다.
      // 상자 · 점수를 보던 중에 화면이 대기실로 바뀌지 않게, 대기실은 「대기실로」를 누르면(11-29)
      if (resultPanel) { syncRematch(view); return undefined; }
      closeResult();
      dropDice();
      return renderRoom(view);
    }
    if (view.status === 'dice') {
      closeResult();
      if (table) { cleanupTable(); }
      return renderDice(view, previous);
    }
    // 주사위를 굴리던 중에 상대가 나감 — 게임을 시작하지 않았으니 승패로 세지 않고, 알린 뒤 방을 정리하고 로비로(서버도 이 방 전적에 넣지 않는다).
    // 그대로 두면 빈 판에 승리 연출이 뜨고 승리로 기록됐다(11-25)
    if (view.status === 'finished' && !table && (previous?.status === 'dice' || !view.topCard) && view.lastEvent?.eventType === 'left' && view.lastEvent.actorSeat !== view.mySeat) {
      toast('상대가 방을 나갔어요', { tone: 'warn' });
      setTimeout(() => leave(true), 0);
      return undefined;
    }
    if (view.status === 'playing' && (!previous || previous.status !== 'playing') && !table?.dealt) {
      opponentLeft = false;
      setMusicScene('game');
      await finishDice(view);
      ensureTable(view);
      table.resetPile(view.topCard);
      await table.deal(view.myHand, getSeatView(view).opponent?.count ?? 5);
      table.dealt = true;
      lastEventId = view.lastEvent?.id ?? null;
      syncTable(view);
      if ((view.bonusMultiplier || 1) > 1) await fx.bonusStart();
      await fx.slab({ text: isMyTurn(view) ? '내가 먼저' : '상대 먼저', color: '#f2b544', ink: '#121a2b', size: 'm', tilt: -6, hold: 0.4 });
      return undefined;
    }
    dropDice();
    ensureTable(view);
    const event = view.lastEvent;
    if (event && event.id !== lastEventId) {
      lastEventId = event.id;
      await animateEvent(event, view, previous);
    }
    syncTable(view);
    if (view.status === 'finished') {
      await showFinished(view);
      syncRematch(view);
    }
    return undefined;
  }

  async function animateEvent(event, view, previous) {
    const mine = event.actorSeat === view.mySeat;
    const at = table.rect.pile();
    if (event.eventType === 'play') {
      const card = event.payload.card;
      if (mine && pendingPlay === card.id) pendingPlay = null;
      else if (mine) await table.flyMine(card.id, card);
      else await table.flyRival(card);
      if (mine) {
        const events = missionEventsForCard(card, { idPrefix: `online:${event.id}` }).map((item) => ({ ...item, mode: 'multi' }));
        if (event.payload.remaining === 1) events.push({ id: `online:${event.id}:onecard`, type: 'one-card', mode: 'multi' });
        applyMissionEvents(events);
      }
      // 카드 효과 — 보통 카드는 작게, 특수 카드 · 한 장 남음은 조금 크게, 조커는 크게. 상대가 낸 카드는 빛 테만
      const tier = !mine ? 'rival' : card.rank === 'JOKER' ? 'big' : ['2', 'A', 'J', '7'].includes(card.rank) || event.payload.remaining === 1 ? 'accent' : 'soft';
      fx.burst(mine ? table.looks.effect : lookFor('effect-classic'), at, { tier, onto: table.pile.lastElementChild });
      if (card.rank === 'JOKER') await fx.jokerTime({ at, owner: mine ? 'me' : 'rival', card });
      else if (card.rank === '2' || card.rank === 'A') await fx.attack({ at, added: card.rank === '2' ? 2 : 3, total: event.payload.attackCount || view.attackCount, owner: mine ? 'me' : 'rival' });
      else if (card.rank === '7' && event.payload.remaining !== 0) { table.setActiveSuit(event.payload.chosenSuit); await fx.suitChange({ at, suit: event.payload.chosenSuit, medallion: table.root.querySelector('.suit-medallion') }); } // 마지막 장으로 낸 7 은 무늬 바뀜 없이 끝
      else if (card.rank === 'J') await fx.skip({ zone: mine ? table.rivalZone : table.meZone, portrait: mine ? table.rivalPortrait : null, owner: mine ? 'me' : 'rival' });
      if (event.payload.remaining === 1) await fx.oneCard({ zone: mine ? table.meZone : table.rivalZone, mine, color: '#f2b544' });
    } else if (event.eventType === 'draw') {
      if (mine) {
        const drawn = view.drawnCards || [];
        applyMissionEvents([{ id: `online:${event.id}:draw`, type: 'draw-card', mode: 'multi', amount: event.payload.count || 1 }]);
        if (drawn.length) await table.drawMine(drawn, view.myHand);
      } else {
        await table.drawRival(event.payload.count || 1);
      }
      if (event.payload.penalty) await fx.penalty({ zone: mine ? table.meZone : table.rivalZone, count: event.payload.count, mine });
    } else if (event.eventType === 'left' && !mine) {
      opponentLeft = true;
      toast('상대가 방을 나갔어요', { tone: 'warn' });
    }
    if (previous && previous.status === 'playing' && view.status === 'playing') table.setTop(view.topCard);
  }

  async function showFinished(view) {
    const key = `multi:${view.roomId}:round:${view.roundNo}`;
    if (resultKey === key) return;
    resultKey = key;
    setMusicScene(null); // 승리 · 패배 잔음악이 들리게(재대결 판이 시작되면 다시 대전 곡)
    closeStickers(); // 판이 끝나면 열린 채팅 · 반응 창을 닫는다(승리 장면 · 상자 위에 떠 있지 않게)
    const { opponent } = getSeatView(view);
    const won = view.winnerSeat === view.mySeat;
    const opponentStars = playerStarsForPoints(opponent?.rating || 0);
    const bonus = (view.bonusMultiplier || 1) > 1;
    const before = loadPlayerProfile();
    const xpBefore = before.seasonXp;
    const rating = recordMatchResult({ won, opponentStars, mode: 'multi', matchId: key, bonusMultiplier: view.bonusMultiplier || 1 });
    applyMissionEvents([
      { id: `${key}:mission:game`, type: 'game', mode: 'multi' },
      ...(won ? [{ id: `${key}:mission:win`, type: 'win', mode: 'multi', opponentStars }] : []),
    ]);
    const look = lookOf(opponent);
    finale?.finish();
    finale = won
      ? fx.victory({
        look: table.looks.victory,
        me: { portrait: avatar.portrait, el: table.meImg },
        rival: { portrait: look.portrait, el: table.rivalImg },
        table: { root: table.root, pile: table.pile, rivalHand: table.rivalZone.querySelector('.rival-hand'), cards: null },
        title: '승리',
        sub: `${josa(opponent?.nickname || '상대', '을/를')} 이겼어요`,
      })
      : fx.defeat({ rival: { name: opponent?.nickname || '상대', portrait: look.portrait }, portrait: table.rivalPortrait });
    await finale.timeline;
    // 보상 상자 — AI 대전처럼 셋 중 하나를 골라 연다(11-29 선생님 「친구 대전은 끝나고 상자가 안 나옴」).
    // 기본 점수는 이 친구를 이기면 받는 점수(상대 점수의 별, ★5 까지)의 몫. 같은 판을 다시 받으면(새로 고침) 상자는 다시 안 나온다
    let box = null;
    let claim = null;
    if (!rating.duplicate) {
      const beforeBox = loadPlayerProfile();
      const boxes = rollRewardBoxes({ won, reward: friendWinReward(opponentStars), bonus, games: beforeBox.games, owned: beforeBox.boxItems });
      const picked = await openRewardBoxes({ host: table.root, boxes, won, veteran: veteranBonus(beforeBox.games), games: beforeBox.games });
      claim = claimRewardBox({ matchId: key, box: picked });
      if (!claim.duplicate) box = { delta: claim.delta, multiplier: claim.multiplier, rarity: picked?.rarity, item: claim.item };
    }
    const after = loadPlayerProfile();
    if (!rating.duplicate) client.setRating(after.points).catch(() => {});
    if (!rating.duplicate) await showRankUp({ host: table.root, from: rankForPoints(before.points), to: rankForPoints(after.points), points: after.points });
    resultPanel = showResult({
      host: table.root, won, delta: rating.delta || 0, bonus, box, profile: after,
      xpGained: after.seasonXp - xpBefore, xpBefore, unlocked: mergeUnlockedItems(rating.unlockedItems || [], claim?.unlockedItems || []),
      subtitle: `이 방 전적 ${view.host?.wins ?? 0} : ${view.guest?.wins ?? 0}`,
      primaryLabel: '재대결 신청',
      onPrimary: () => (resultPanel?.rematch === 'room' ? goRoom() : run(() => client.requestRematch())),
      onHome: () => leave(true),
      corner: chat ? { label: '채팅', onClick: () => toggleResultChat() } : null,
    });
    setUnread(unread); // 상자를 고르는 동안 온 말이 있으면 결과 판 채팅 단추에도 숫자
    resultPanel.scene = finale; // 판을 걷을 때 승리 · 패배 장면도 함께 멈춘다(전에는 없는 이름 scene 이라 여기서 오류가 났다)
  }

  // ── 재대결 — 결과 판의 단추 · 알림 줄을 서버 판에 맞춘다(11-29 선생님 「재대결 신청을 알아보기 힘듦」).
  // 전에는 결과 판을 한 번 그린 뒤로 그대로라, 내가 신청해도 단추 이름이 안 바뀌고(한 번 더 누르면 신청이 꺼졌다)
  // 상대가 신청해도 아무 표시가 없었다. 상대가 나가도 단추가 그대로였다
  function syncRematch(view) {
    if (!resultPanel || !view) return;
    const { mine, opponent } = getSeatView(view);
    const name = opponent?.nickname || '상대';
    const state = roomGone || opponentLeft ? 'left'
      : view.status === 'waiting' || !opponent ? 'room'
        : mine?.ready ? 'mine'
          : opponent.ready ? 'theirs' : 'open';
    if (resultPanel.rematch === state) return;
    resultPanel.rematch = state;
    resultPanel.setAction({
      open: { label: '재대결 신청' },
      mine: { label: '재대결 신청 취소', note: `재대결을 신청했어요.\n${josa(name, '이/가')} 받으면 바로 시작해요`, tone: 'wait' },
      theirs: { label: '재대결 받기', note: `${josa(name, '이/가')} 재대결을 신청했어요`, tone: 'good' },
      room: { label: '대기실로', note: '상대가 방을 나갔어요.\n대기실에서 같은 방 코드로 새 친구를 기다릴 수 있어요', tone: 'warn' },
      left: { note: '상대가 방을 나갔어요', tone: 'warn', hidden: true },
    }[state]);
    if (state === 'theirs') play('pluck', { rate: 1.2, volume: 0.7 });
  }

  // 상대가 나간 뒤 대기실로 — 같은 방 코드로 다시 친구를 기다린다
  function goRoom() {
    if (!applied || applied.status !== 'waiting') return;
    cleanupTable();
    renderRoom(applied);
  }

  // 방이 없어짐(방장이 대기실 · 결과 화면에서 나가면 서버가 방을 지운다) — 결과 판이면 판에 알리고, 아니면 알린 뒤 로비로
  function handleGone() {
    if (closed || roomGone) return;
    roomGone = true;
    if (resultPanel) { syncRematch(applied); return; }
    toast('상대가 방을 나갔어요', { tone: 'warn' });
    setTimeout(() => leave(true), 0);
  }

  function closeResult() {
    resultPanel?.scene?.finish?.();
    resultPanel?.close();
    resultPanel = null;
  }

  // ── 주사위(두 사람이 각자 굴림)
  function renderDice(view) {
    const { mine, opponent } = getSeatView(view);
    if (!diceOverlay) {
      const myDie = h('div.die', { vars: { '--die': '#f2b544' } }, h('div.die-cube', {}, ...[1, 2, 3, 4, 5, 6].map((value) => h('div.die-face', { dataset: { value } }, ...Array.from({ length: 9 }, (_, index) => h(`i${({ 1: [5], 2: [1, 9], 3: [1, 5, 9], 4: [1, 3, 7, 9], 5: [1, 3, 5, 7, 9], 6: [1, 3, 4, 6, 7, 9] })[value].includes(index + 1) ? '.on' : ''}`))))));
      const theirDie = myDie.cloneNode(true);
      theirDie.style.setProperty('--die', onlineLook(opponent?.nickname || '').color);
      const note = h('p.dice-note', { role: 'status' }, '각자 주사위를 굴려요');
      const button = h('button.btn.primary.dice-btn', { type: 'button', onClick: () => rollMine() }, '주사위 굴리기');
      // 나가기 — 상대가 굴리지 않거나 연결이 끊겨도 방에서 나올 수 있게(시즌 1부터 주사위 화면엔 나가는 단추가 없어 갇혔다, 11-25)
      const top = h('header.page-top.dice-top', {},
        h('button.icon-btn', { type: 'button', 'aria-label': '방 나가기', onClick: () => leave(), html: '<svg viewBox="0 0 24 24"><path d="M14.5 5 8 12l6.5 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>' }),
        h('h1.page-title', {}, '주사위'), pill);
      diceOverlay = { el: h('div.versus.is-online', {}, h('div.vs-bg'), top, h('div.dice-panel', {},
        h('div.dice-row', {}, h('div.dice-col', {}, myDie, h('small', {}, mine?.nickname || '나'), h('b.dice-value.mine', {}, '')), h('div.dice-col', {}, theirDie, h('small', {}, opponent?.nickname || '상대'), h('b.dice-value.theirs', {}, ''))),
        note, button)), myDie, theirDie, note, button, shown: [null, null], rolls: [Promise.resolve(), Promise.resolve()], tieId: null };
      host.replaceChildren(diceOverlay.el);
      roomEl = null;
    }
    const myValue = view.mySeat === 0 ? view.host?.die : view.guest?.die;
    const theirValue = view.mySeat === 0 ? view.guest?.die : view.host?.die;
    // 같은 눈이면 서버는 두 눈을 둔 채 diceTie 를 켜고, 누가 다시 굴리면 두 눈을 지운다.
    // 같은 눈이 풀리면(또는 새 같은 눈이면) 보인 눈을 비워, 새 눈이 앞 눈과 같은 수여도 다시 굴러가게 한다
    const tieId = view.diceTie ? (view.lastEvent?.eventType === 'dice_tie' ? view.lastEvent.id : diceOverlay.tieId ?? 'tie') : null;
    if (diceOverlay.tieId !== null && diceOverlay.tieId !== tieId) diceOverlay.shown = [null, null];
    diceOverlay.tieId = tieId;
    showDie(0, myValue);
    showDie(1, theirValue);
    // 같은 눈이면 두 사람 모두 다시 굴릴 수 있다 — 시즌 1은 같은 눈 판을 받으면 내 눈을 다시 굴리며 단추를 도로 잠가 둘 다 갇혔다(11-25)
    diceOverlay.button.disabled = Boolean(myValue) && !view.diceTie;
    diceOverlay.button.textContent = view.diceTie ? '다시 굴리기' : '주사위 굴리기';
    diceOverlay.note.textContent = view.diceTie ? '같은 눈이에요. 다시 굴려요' : myValue && !theirValue ? '상대가 굴릴 때까지 기다려요' : '각자 주사위를 굴려요';
  }

  // 주사위 하나 — 새 눈이면 굴리고(멈춘 뒤 숫자), 눈이 지워졌으면 숫자도 지운다
  function showDie(index, value) {
    const overlay = diceOverlay;
    const label = overlay.el.querySelector(index === 0 ? '.dice-value.mine' : '.dice-value.theirs');
    if (!value) {
      overlay.shown[index] = null;
      label.textContent = '';
      overlay.rolls[index] = Promise.resolve();
      return overlay.rolls[index];
    }
    if (overlay.shown[index] === value) return overlay.rolls[index];
    overlay.shown[index] = value;
    label.textContent = '';
    overlay.rolls[index] = rollDie(index === 0 ? overlay.myDie : overlay.theirDie, value).then(() => { if (overlay.shown[index] === value) label.textContent = String(value); });
    return overlay.rolls[index];
  }

  async function rollMine() {
    if (!diceOverlay || diceOverlay.button.disabled) return;
    diceOverlay.button.disabled = true;
    const view = await run(() => client.rollDice());
    // 굴리지 못했으면(연결 끊김 · 판이 바뀜) 단추를 판에 맞게 되살리고 서버 판을 다시 받는다 — 시즌 1은 여기서도 잠긴 채였다
    if (!view && diceOverlay && applied?.status === 'dice') {
      renderDice(applied);
      client.refresh().catch(() => {});
    }
  }

  async function finishDice(view) {
    if (!diceOverlay) return;
    const myValue = view.mySeat === 0 ? view.host?.die : view.guest?.die;
    const theirValue = view.mySeat === 0 ? view.guest?.die : view.host?.die;
    // 같은 눈에서 곧장 시작됐으면(두 사람이 거의 함께 다시 굴림) 두 눈 모두 새로 굴러가게
    if (diceOverlay.tieId !== null) diceOverlay.shown = [null, null];
    diceOverlay.button.disabled = true;
    await Promise.all([showDie(0, myValue), showDie(1, theirValue)]);
    if (!diceOverlay) return;
    diceOverlay.note.textContent = isMyTurn(view) ? `${myValue} 대 ${theirValue}, 내가 먼저 내요` : `${myValue} 대 ${theirValue}, 상대가 먼저 내요`;
    await wait(settings.reduced() ? 200 : 900);
    if (!diceOverlay) return;
    await gsap.to(diceOverlay.el, { opacity: 0, duration: 0.25 });
    dropDice();
  }

  function dropDice() {
    diceOverlay?.el.remove();
    diceOverlay = null;
  }

  // ── 스티커 · 채팅 — 채팅이 되는 서버면 반응 단추가 채팅 단추가 되고, 채팅 자리(최근 세 마디)가 펴지며 쓰는 칸 · 스티커 한 줄이 붙는다
  // (11-29 선생님 「채팅창이 게임 하고 있는 중에는 너무 커서」 — 전에는 큰 스티커 두 줄 · 기록 · 쓰는 칸이 휴대폰 탁자의 반을 덮었다)
  function toggleStickers() {
    if (stickerPanel) { closeStickers(); return; }
    stickerPanel = stickerPicker({ onPick: (key) => { closeStickers(); run(() => client.sendEmote(key)); } });
    if (chat) {
      mountChatDock();
      stickerPanel.classList.add('has-chat');
      stickerPanel.append(chat.el);
      chatDock.append(stickerPanel);
      chatDock.classList.add('is-open');
      setUnread(0);
    } else {
      table.rivalZone.append(stickerPanel);
    }
  }

  function closeStickers() {
    stickerPanel?.remove();
    stickerPanel = null;
    chatDock?.classList.remove('is-open');
  }

  // 게임판에 채팅 자리 붙이기 — 판마다 게임판을 새로 만들므로 그때마다(채팅이 되는 서버에서만)
  function mountChatDock() {
    if (!chat || !table) return;
    if (!chatDock) {
      chatDock = h('div.chat-dock');
      chatDock.append(chat.feed);
      chat.feed.addEventListener('click', () => { if (!stickerPanel) toggleStickers(); });
    }
    if (chatDock.parentElement !== table.rivalZone) table.rivalZone.append(chatDock);
  }

  // 결과 화면 채팅 — 결과 판 오른쪽 위 채팅 단추로 판 안에 채팅 칸을 펴고 접는다
  // (결과 화면에서는 승리 · 패배 장면 막이 게임판을 덮어 상대 칸의 채팅 단추를 누를 수 없다)
  function toggleResultChat() {
    if (!chat || !resultPanel) return;
    if (!resultPanel.toggleAside(chat.el)) return;
    chat.scrollEnd();
    setUnread(0);
    chat.input.focus({ preventScroll: true });
  }

  // ── 채팅(11-29) — 11-29 SQL 을 넣은 서버만(판 보기에 chat 이 있음). 그 전에는 칸도 단추도 그대로 반응만
  function ensureChat(view) {
    if (chat || view?.chat !== true) return;
    chat = createChat({ onSend: (text) => sendChat(text) });
    labelChatToggle();
    mountChatDock();
  }

  function labelChatToggle() {
    if (!chat || !table?.emoteToggle) return;
    table.emoteToggle.textContent = '채팅';
    table.emoteToggle.setAttribute('aria-label', '채팅 · 반응 보내기');
  }

  // 카드 내기와 따로 보낸다(busy 를 쓰지 않음) — 채팅 중에도 내 차례 카드를 낼 수 있게
  async function sendChat(text) {
    try {
      const sent = await client.sendChat(text);
      showChat({ id: sent?.id, actorSeat: sent?.actorSeat ?? applied?.mySeat, text: sent?.text || text });
      return true;
    } catch (error) {
      toast(friendly(error.message), { anchor: chat?.input, tone: 'warn' });
      play('error');
      return false;
    }
  }

  // 받은 말 · 보낸 말 — 기록 · 게임판 최근 세 마디에 한 줄, 게임판이면 말한 사람 얼굴 옆 말풍선. 상대 말은 소리 · 말이 안 보이는 곳이면 채팅 단추에 숫자
  function showChat({ id, actorSeat, text }) {
    if (!chat || !applied || closed) return;
    const mine = actorSeat === applied.mySeat;
    if (!chat.add({ id, mine, name: getSeatView(applied).opponent?.nickname || '상대', text })) return; // 내가 보낸 말이 실시간으로 한 번 더 옴
    if (table) showSay(mine ? table.meBubble : table.rivalBubble, text);
    if (mine) return;
    play('pluck', { rate: 1.2, volume: 0.6 });
    // 대기실 · 채팅 창 · 결과 판에 칸이 펴져 있거나, 게임 중이라 최근 세 마디가 보이면 이미 보인다(결과 화면에서는 승리 장면 막이 덮음)
    const seen = chat.el.isConnected || (chatDock?.isConnected && !resultPanel);
    if (!seen) setUnread(unread + 1);
  }

  // 안 읽은 상대 말 수 — 게임판 채팅 단추와 결과 판 채팅 단추에 함께
  function setUnread(count) {
    unread = count;
    for (const button of [table?.emoteToggle, resultPanel?.cornerButton]) {
      if (!button) continue;
      button.classList.toggle('has-unread', count > 0);
      button.dataset.unread = String(Math.min(count, 9));
    }
  }

  function handleEmote(event) {
    if (!table || !applied) return;
    const mine = event.actorSeat === applied.mySeat;
    showSticker(mine ? table.meBubble : table.rivalBubble, event.payload?.emote);
    if (mine) applyMissionEvents([{ id: `online:${event.id}:emote`, type: 'emote', mode: 'multi' }]);
  }

  // ── 나가기
  function cleanupTable() {
    finale?.finish();
    finale = null;
    closeResult();
    closeStickers(); // 열린 채 판을 걷으면 다음 판 첫 누름이 창을 닫기만 했다
    unread = 0;
    toys?.destroy();
    table?.destroy();
    table = null;
    toys = null;
    director.reset();
    director = createDirector();
  }

  async function leave(skipConfirm = false) {
    if (closed) return;
    const status = applied?.status;
    if (!skipConfirm && (status === 'playing' || status === 'dice')) {
      const ok = await confirmModal({ title: '방에서 나갈까요?', message: status === 'dice' ? '지금 나가면 이 대전이 끝나요.' : '게임 중에 나가면 상대의 승리가 돼요.', confirmLabel: '나가기', cancelLabel: '계속하기' });
      if (!ok || closed) return;
    }
    closed = true;
    try { await client.leave(); } catch { /* 나가기는 최선만 */ }
    cleanupTable();
    dropDice();
    exit();
  }

  function exit() {
    closed = true;
    client.detachRoom({ forget: false }).catch(() => {});
    onExit?.();
  }

  return { leave };
}
