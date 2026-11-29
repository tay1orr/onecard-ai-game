// 친구와 대전 주사위 시험 — 진짜 서버에는 닿지 않는다.
// Supabase 요청(로그인 · RPC)과 실시간 연결을 모두 이 파일 안의 가짜 서버가 받는다(SQL 과 같은 규칙을 짧게 옮김).
// 안전장치: 브라우저가 supabase.co 를 127.0.0.1 로 찾게 해서, 혹시 새는 요청이 있어도 밖으로 나가지 않는다.
//  1) 같은 눈 → 두 사람 모두 「다시 굴리기」가 켜진다(11-25 고침 전에는 둘 다 잠겨 갇혔다)
//  2) 같은 눈 방에 다시 들어와도(새로 고침 → 친구와 대전) 「다시 굴리기」가 켜져 있다
//  3) 다시 굴려 게임이 시작된다(두 사람 모두 패 다섯 장)
//  4) 주사위 화면에서 나가기 → 나간 사람은 로비, 남은 사람은 알림 뒤 로비 · 승패 기록 없음
//  5) (11-29) 상대 캐릭터 = 상대가 장착한 캐릭터 · 대기실 채팅(판이 와도 쓰던 글 · 입력 칸 그대로) · 게임 중 채팅 말풍선 · 채팅 단추 숫자
//     · 판 끝 보상 상자 · 재대결 알림(상대가 신청 → 「재대결 받기」 빛남 / 내가 신청 → 「재대결 신청 취소」) · 결과 화면 채팅 창이 결과 판에 안 가림 · 받으면 주사위
//  6) (11-29) 결과 화면에서 방장이 나가면 손님 결과 판에 알림 · 재대결 단추 숨김
//  7) (11-29) SQL 을 넣기 전 서버(캐릭터 · 채팅 함수 없음) — 예전처럼 닉네임으로 정한 모습 · 채팅 없이 반응만 · 상자 · 재대결은 그대로,
//     결과 화면에서 손님이 나가면 방장 결과 판에 알림 · 대기실로
// node tests/e2e/online-dice.mjs [--mobile] [--dist=<빌드 폴더>]   (먼저 npm run build)
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const mobile = process.argv.includes('--mobile');
const dist = (process.argv.find((arg) => arg.startsWith('--dist=')) || '').slice(7) || path.join(root, 'dist');
const PORT = 4199;
const BASE = `http://127.0.0.1:${PORT}/`;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const SHOTS = path.join(root, 'tests/e2e/_shots');
const tag = mobile ? 'm' : 'd';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 가짜 서버(방 · 사건 · 주사위)
const users = new Map(); // 토큰 → uid
const rooms = new Map();
const hidden = new Map(); // 방 → 패 · 덱
const events = [];
const sockets = new Set();
const leaked = [];
let nextEvent = 1;
let nextBinding = 100;
let diceQueue = [];
const rpcLog = [];
const rpcErrors = [];
// 11-29 SQL 을 넣은 서버(캐릭터 · 채팅) — false 면 그 전 서버(함수가 없고 판 보기에 chat · avatar 가 없음)
let newSql = true;
const NEW_RPCS = new Set(['onecard_set_avatar', 'onecard_send_chat']);

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function signUp() {
  const uid = crypto.randomUUID();
  const exp = Math.floor(Date.now() / 1000) + 86400 * 30;
  const token = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: uid, role: 'authenticated', aud: 'authenticated', exp, is_anonymous: true })}.mock`;
  users.set(token, uid);
  const now = new Date().toISOString();
  return { access_token: token, token_type: 'bearer', expires_in: 86400 * 30, expires_at: exp, refresh_token: `refresh-${uid}`, user: { id: uid, aud: 'authenticated', role: 'authenticated', email: '', phone: '', app_metadata: { provider: 'anonymous', providers: [] }, user_metadata: {}, identities: [], created_at: now, updated_at: now, is_anonymous: true } };
}
class Raise extends Error {}
const raise = (code) => { throw new Raise(code); };
const seatOf = (room, uid) => (room.host_id === uid ? 0 : room.guest_id === uid ? 1 : raise('ROOM_NOT_FOUND'));
const roomFor = (id, uid) => { const room = rooms.get(id); if (!room) raise('ROOM_NOT_FOUND'); seatOf(room, uid); return room; };
function addEvent(room, seat, type, payload = {}) { events.push({ id: nextEvent++, room_id: room.id, actor_seat: seat, event_type: type, payload, created_at: new Date().toISOString() }); }
function bump(room) { room.version += 1; pushRoom(room, 'UPDATE'); }

function viewOf(room, uid) {
  const seat = seatOf(room, uid);
  const secret = hidden.get(room.id) || {};
  const last = [...events].reverse().find((event) => event.room_id === room.id && event.event_type !== 'chat'); // 11-29 SQL: 마지막 사건에 채팅은 안 넣음
  const player = (prefix) => ({ nickname: room[`${prefix}_nickname`], ready: room[`${prefix}_ready`], die: room[`${prefix}_die`], count: room[`${prefix}_count`], wins: room[`${prefix}_wins`], rating: room[`${prefix}_rating`], cardBack: room[`${prefix}_card_back`], ...(newSql ? { avatar: room[`${prefix}_avatar`] ?? null } : {}), connected: true });
  return {
    roomId: room.id, code: room.code, status: room.status, mySeat: seat, version: room.version, roundNo: room.round_no,
    bonusMultiplier: room.bonus_multiplier, currentSeat: room.current_seat, activeSuit: room.active_suit, attackCount: room.attack_count,
    freePlay: room.free_play, topCard: room.top_card, drawCount: (secret.draw || []).length, winnerSeat: room.winner_seat, diceTie: room.dice_tie,
    ...(newSql ? { chat: true } : {}),
    host: player('host'), guest: room.guest_id ? player('guest') : null,
    myHand: (seat === 0 ? secret.host : secret.guest) || [],
    lastEvent: last ? { id: last.id, eventType: last.event_type, actorSeat: last.actor_seat, payload: last.payload, createdAt: last.created_at } : null,
  };
}

function startGame(room, first) {
  const suits = ['hearts', 'diamonds', 'spades', 'clubs'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const deck = suits.flatMap((suit) => ranks.map((rank) => ({ id: `${suit}-${rank}`, suit, rank })));
  deck.push({ id: 'joker-1', suit: 'joker', rank: 'JOKER' }, { id: 'joker-2', suit: 'joker', rank: 'JOKER' });
  for (let index = deck.length - 1; index > 0; index -= 1) { const other = (index * 7919 + 13) % (index + 1); [deck[index], deck[other]] = [deck[other], deck[index]]; }
  const host = deck.slice(0, 5);
  const guest = deck.slice(5, 10);
  const rest = deck.slice(10);
  const topIndex = rest.findIndex((card) => !['A', '2', '7', 'J', 'Q', 'K', 'JOKER'].includes(card.rank));
  const [top] = rest.splice(topIndex, 1);
  hidden.set(room.id, { host, guest, draw: rest });
  Object.assign(room, { status: 'playing', current_seat: first, round_no: room.round_no + 1, active_suit: top.suit, attack_count: 0, free_play: false, top_card: top, host_count: 5, guest_count: 5, winner_seat: null, dice_tie: false, bonus_multiplier: 1, host_ready: false, guest_ready: false });
}

// 방 코드 — 진짜 서버(onecard_random_code)와 같은 글자. 앱은 헷갈리는 I · O · 0 · 1 을 받지 않아, 이 글자가 섞이면 손님이 못 들어간다(11-25 시험이 네 판에 한 번꼴로 멈췄다)
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RPC = {
  onecard_create_room(uid, { p_nickname }) {
    const room = { id: crypto.randomUUID(), code: Array.from({ length: 6 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join(''), status: 'waiting', host_id: uid, guest_id: null, host_nickname: p_nickname, guest_nickname: null, host_ready: false, guest_ready: false, host_die: null, guest_die: null, dice_tie: false, host_wins: 0, guest_wins: 0, host_rating: 0, guest_rating: 0, host_card_back: 'back-classic', guest_card_back: 'back-classic', host_avatar: null, guest_avatar: null, host_count: 0, guest_count: 0, current_seat: null, active_suit: null, attack_count: 0, free_play: false, top_card: null, winner_seat: null, bonus_multiplier: 1, round_no: 0, version: 1 };
    rooms.set(room.id, room);
    addEvent(room, 0, 'room_created');
    return viewOf(room, uid);
  },
  onecard_join_room(uid, { p_code, p_nickname }) {
    const room = [...rooms.values()].find((entry) => entry.code === p_code) || raise('ROOM_NOT_FOUND');
    if (room.guest_id && room.guest_id !== uid) raise('ROOM_FULL');
    if (room.guest_id !== uid) room.guest_avatar = null; // 11-29 SQL 트리거: 손님이 바뀌면 손님 캐릭터를 비움
    Object.assign(room, { guest_id: uid, guest_nickname: p_nickname });
    addEvent(room, 1, 'joined');
    bump(room);
    return viewOf(room, uid);
  },
  onecard_set_rating(uid, { p_room_id, p_rating }) { const room = roomFor(p_room_id, uid); room[seatOf(room, uid) ? 'guest_rating' : 'host_rating'] = p_rating; bump(room); return viewOf(room, uid); },
  onecard_set_card_back(uid, { p_room_id, p_card_back }) { const room = roomFor(p_room_id, uid); room[seatOf(room, uid) ? 'guest_card_back' : 'host_card_back'] = p_card_back; bump(room); return viewOf(room, uid); },
  // ── 11-29 SQL(newSql 일 때만 있음)
  onecard_set_avatar(uid, { p_room_id, p_avatar }) {
    const room = roomFor(p_room_id, uid);
    room[seatOf(room, uid) ? 'guest_avatar' : 'host_avatar'] = /^avatar-[a-z0-9-]{1,48}$/.test(p_avatar || '') ? p_avatar : null;
    bump(room);
    return viewOf(room, uid);
  },
  onecard_send_chat(uid, { p_room_id, p_text }) {
    const text = String(p_text || '').replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 40).trim();
    if (!text) raise('CHAT_EMPTY');
    if (text === '거절 시험') raise('CHAT_RATE_LIMIT'); // 못 보냈을 때 쓴 글이 되살아나는지 보려고 늘 거절하는 글
    const room = roomFor(p_room_id, uid);
    if (!room.guest_id) raise('WAITING_FOR_GUEST');
    const seat = seatOf(room, uid);
    if (events.some((event) => event.room_id === room.id && event.actor_seat === seat && event.event_type === 'chat' && Date.now() - Date.parse(event.created_at) < 800)) raise('CHAT_RATE_LIMIT');
    addEvent(room, seat, 'chat', { text });
    const event = events.at(-1);
    pushEvent(event);
    return { id: event.id, actorSeat: seat, text };
  },
  // ── 판 끝 · 재대결(SQL 과 같은 규칙을 짧게 — 시험은 방장 패를 낼 수 있는 한 장으로 바꿔 두고 그 카드로 끝낸다)
  onecard_play_card(uid, { p_room_id, p_card_id, p_chosen_suit }) {
    const room = roomFor(p_room_id, uid);
    if (room.status !== 'playing') raise('GAME_NOT_PLAYING');
    const seat = seatOf(room, uid);
    if (room.current_seat !== seat) raise('NOT_YOUR_TURN');
    const secret = hidden.get(room.id);
    const key = seat ? 'guest' : 'host';
    const card = secret[key].find((entry) => entry.id === p_card_id) || raise('CARD_NOT_IN_HAND');
    secret[key] = secret[key].filter((entry) => entry.id !== p_card_id);
    const remaining = secret[key].length;
    Object.assign(room, { top_card: card, active_suit: card.rank === '7' ? p_chosen_suit : card.suit, current_seat: card.rank === 'J' ? seat : 1 - seat, [`${key}_count`]: remaining });
    if (remaining === 0) {
      Object.assign(room, { status: 'finished', winner_seat: seat, host_ready: false, guest_ready: false });
      room[`${key}_wins`] += 1;
    }
    addEvent(room, seat, 'play', { card, chosenSuit: card.rank === '7' ? p_chosen_suit : null, extraTurn: card.rank === 'J', remaining, attackCount: room.attack_count });
    bump(room);
    return viewOf(room, uid);
  },
  onecard_request_rematch(uid, { p_room_id }) {
    const room = roomFor(p_room_id, uid);
    if (room.status !== 'finished') raise('GAME_NOT_FINISHED');
    if (!room.guest_id) raise('WAITING_FOR_GUEST');
    const seat = seatOf(room, uid);
    const key = seat ? 'guest_ready' : 'host_ready';
    room[key] = !room[key];
    addEvent(room, seat, 'rematch_ready', { ready: room[key] });
    if (room.host_ready && room.guest_ready) {
      Object.assign(room, { status: 'dice', host_die: null, guest_die: null, dice_tie: false, current_seat: null, active_suit: null, attack_count: 0, free_play: false, top_card: null, host_count: 0, guest_count: 0, winner_seat: null, bonus_multiplier: 1 });
      addEvent(room, null, 'rematch_started');
    }
    bump(room);
    return viewOf(room, uid);
  },
  onecard_ping(uid, { p_room_id }) { roomFor(p_room_id, uid); return { ok: true }; },
  onecard_get_view(uid, { p_room_id }) { return viewOf(roomFor(p_room_id, uid), uid); },
  onecard_set_ready(uid, { p_room_id }) {
    const room = roomFor(p_room_id, uid);
    if (!room.guest_id) raise('WAITING_FOR_GUEST');
    if (room.status !== 'waiting') raise('ROOM_ALREADY_STARTED');
    const key = seatOf(room, uid) ? 'guest_ready' : 'host_ready';
    room[key] = !room[key];
    if (room.host_ready && room.guest_ready) Object.assign(room, { status: 'dice', bonus_multiplier: 1 });
    addEvent(room, seatOf(room, uid), 'ready_changed', { ready: room[key] });
    bump(room);
    return viewOf(room, uid);
  },
  onecard_roll_dice(uid, { p_room_id }) {
    const room = roomFor(p_room_id, uid);
    if (room.status !== 'dice') raise('NOT_DICE_PHASE');
    const seat = seatOf(room, uid);
    if (room.dice_tie && room.host_die != null && room.guest_die != null) Object.assign(room, { host_die: null, guest_die: null, dice_tie: false });
    if (room[seat ? 'guest_die' : 'host_die'] != null) raise('DIE_ALREADY_ROLLED');
    const die = diceQueue.length ? diceQueue.shift() : 1 + Math.floor(Math.random() * 6);
    room[seat ? 'guest_die' : 'host_die'] = die;
    room.version += 1;
    addEvent(room, seat, 'dice_roll', { value: die });
    if (room.host_die != null && room.guest_die != null) {
      if (room.host_die === room.guest_die) {
        room.dice_tie = true;
        addEvent(room, null, 'dice_tie', { host: room.host_die, guest: room.guest_die });
      } else {
        const first = room.host_die > room.guest_die ? 0 : 1;
        startGame(room, first);
        addEvent(room, null, 'game_started', { hostDie: room.host_die, guestDie: room.guest_die, firstSeat: first, bonusMultiplier: 1 });
      }
    }
    bump(room);
    return viewOf(room, uid);
  },
  onecard_leave_room(uid, { p_room_id }) {
    const room = rooms.get(p_room_id);
    if (!room || (room.host_id !== uid && room.guest_id !== uid)) return { left: true };
    const seat = seatOf(room, uid);
    if (['playing', 'dice'].includes(room.status) && room.guest_id) {
      Object.assign(room, { status: 'finished', winner_seat: 1 - seat, host_ready: false, guest_ready: false });
      if (room.status === 'playing') room[seat ? 'host_wins' : 'guest_wins'] += 1;
      addEvent(room, seat, 'left');
      bump(room);
    } else if (seat === 1) {
      Object.assign(room, { guest_id: null, guest_nickname: null, guest_ready: false, guest_die: null, guest_rating: 0, guest_card_back: 'back-classic', guest_avatar: null, host_ready: false, host_die: null, status: 'waiting', dice_tie: false, host_wins: 0, guest_wins: 0, bonus_multiplier: 1 });
      bump(room);
    } else {
      rooms.delete(room.id);
      pushRoom(room, 'DELETE');
    }
    return { left: true };
  },
};

// 실시간 — Phoenix 채널(vsn 2.0.0: [join_ref, ref, topic, event, payload])
function pushRoom(room, type) {
  const record = { id: room.id, version: room.version, status: room.status, host_last_seen: new Date().toISOString(), guest_last_seen: new Date().toISOString() };
  const columns = [{ name: 'id', type: 'uuid' }, { name: 'version', type: 'int4' }, { name: 'status', type: 'text' }, { name: 'host_last_seen', type: 'timestamptz' }, { name: 'guest_last_seen', type: 'timestamptz' }];
  for (const socket of sockets) {
    for (const [topic, joined] of socket.topics) {
      for (const binding of joined.bindings) {
        if (binding.table !== 'onecard_rooms' || binding.filter !== `id=eq.${room.id}`) continue;
        socket.ws.send(JSON.stringify([joined.joinRef, null, topic, 'postgres_changes', { ids: [binding.id], data: { schema: 'public', table: 'onecard_rooms', commit_timestamp: new Date().toISOString(), type, record: type === 'DELETE' ? {} : record, old_record: { id: room.id }, columns, errors: null } }]));
      }
    }
  }
}

// 기록 표에 새 줄(채팅) — 실시간 INSERT 로 그 방을 듣는 사람에게
function pushEvent(event) {
  const columns = [{ name: 'id', type: 'int8' }, { name: 'room_id', type: 'uuid' }, { name: 'actor_seat', type: 'int2' }, { name: 'event_type', type: 'text' }, { name: 'payload', type: 'jsonb' }, { name: 'created_at', type: 'timestamptz' }];
  for (const socket of sockets) {
    for (const [topic, joined] of socket.topics) {
      for (const binding of joined.bindings) {
        if (binding.table !== 'onecard_events' || binding.filter !== `room_id=eq.${event.room_id}`) continue;
        socket.ws.send(JSON.stringify([joined.joinRef, null, topic, 'postgres_changes', { ids: [binding.id], data: { schema: 'public', table: 'onecard_events', commit_timestamp: new Date().toISOString(), type: 'INSERT', record: event, old_record: {}, columns, errors: null } }]));
      }
    }
  }
}

async function wire(context) {
  const cors = (request) => ({ 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS', 'access-control-allow-headers': request.headers()['access-control-request-headers'] || 'authorization, apikey, content-type, x-client-info', 'access-control-expose-headers': 'content-range' });
  await context.route(/supabase\.co/, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (status, body) => route.fulfill({ status, headers: { ...cors(request), 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors(request), body: '' });
    if (url.pathname === '/auth/v1/signup') return json(200, signUp());
    const token = (request.headers().authorization || '').replace(/^Bearer\s+/i, '');
    if (url.pathname === '/auth/v1/user') { const uid = users.get(token); return uid ? json(200, { id: uid, aud: 'authenticated', role: 'authenticated', is_anonymous: true, app_metadata: {}, user_metadata: {} }) : json(401, { message: 'no user' }); }
    if (url.pathname.startsWith('/auth/v1/')) return json(200, {});
    const rpc = url.pathname.match(/^\/rest\/v1\/rpc\/(\w+)$/);
    if (rpc) {
      const handler = !newSql && NEW_RPCS.has(rpc[1]) ? null : RPC[rpc[1]];
      const uid = users.get(token);
      if (!handler || !uid) { rpcErrors.push(`${rpc[1]}:없음`); return json(404, { code: 'PGRST202', message: `mock: ${rpc[1]} 없음`, details: null, hint: null }); }
      rpcLog.push(rpc[1]);
      try { return json(200, handler(uid, JSON.parse(request.postData() || '{}'))); } catch (error) {
        if (error instanceof Raise) { rpcErrors.push(`${rpc[1]}:${error.message}`); return json(400, { code: 'P0001', message: error.message, details: null, hint: null }); }
        throw error;
      }
    }
    if (url.pathname.startsWith('/rest/v1/')) return json(request.method() === 'GET' ? 200 : 201, []);
    leaked.push(request.url());
    return json(404, { message: 'mock: 모르는 요청' });
  });
  await context.routeWebSocket(/supabase\.co/, (ws) => {
    const socket = { ws, topics: new Map() };
    sockets.add(socket);
    ws.onMessage((raw) => {
      let message;
      try { message = JSON.parse(String(raw)); } catch { return; }
      const [joinRef, ref, topic, event, payload] = message;
      const reply = (response = {}) => ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response }]));
      if (event === 'phx_join') {
        const bindings = (payload?.config?.postgres_changes || []).map((binding) => ({ ...binding, id: nextBinding++ }));
        socket.topics.set(topic, { joinRef, bindings });
        reply({ postgres_changes: bindings.map(({ id, event: kind, schema, table, filter }) => ({ id, event: kind, schema, table, filter })) });
      } else if (event === 'phx_leave') { socket.topics.delete(topic); reply(); } else if (event !== 'access_token' && ref) reply();
    });
    ws.onClose(() => sockets.delete(socket));
  });
}

// ── 화면
const results = [];
const check = (ok, label) => { results.push({ ok, label }); console.log(`${ok ? '통과' : '실패'} ${label}`); };
const diceState = (page) => page.evaluate(() => {
  const button = document.querySelector('.versus.is-online .dice-btn');
  return button ? { disabled: button.disabled, text: button.textContent, note: document.querySelector('.versus.is-online .dice-note')?.textContent, mine: document.querySelector('.dice-value.mine')?.textContent, theirs: document.querySelector('.dice-value.theirs')?.textContent, back: Boolean(document.querySelector('.versus.is-online .dice-top .icon-btn')) } : null;
});

const pageErrors = []; // 화면 오류 · 콘솔 오류(서버가 거절한 요청의 「Failed to load resource」는 빼고)
async function player(browser, name, points = null, avatar = null) {
  const context = await browser.newContext(mobile
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ko-KR' }
    : { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: 'ko-KR' });
  await context.addInitScript(({ nickname, points: seedPoints, avatar: seedAvatar }) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    if (!localStorage.getItem('onecard-s2-settings')) localStorage.setItem('onecard-s2-settings', JSON.stringify({ seenOpening: true, sound: false, speed: 2, effects: 'full', nickname }));
    localStorage.setItem('onecard-s2-gift-shown', '1');
    // 점수 · 캐릭터를 정해 두는 사람(대기실 모습 찍기 · 상대 캐릭터 시험) — 처음 한 번만
    if ((seedPoints != null || seedAvatar) && !localStorage.getItem('onecard-player-profile-v2')) localStorage.setItem('onecard-player-profile-v2', JSON.stringify({ version: 4, seasonId: 's2', points: seedPoints ?? 0, peakPoints: seedPoints ?? 0, wins: 120, games: 200, ...(seedAvatar ? { equipped: { avatar: seedAvatar } } : {}) }));
  }, { nickname: name, points, avatar });
  await wire(context);
  const page = await context.newPage();
  page.on('pageerror', (error) => { pageErrors.push(`[${name}] ${error.message}`); console.log(`[${name}] 화면 오류: ${error.message}`); });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    console.log(`[${name}] 콘솔 오류: ${message.text().slice(0, 300)}`);
    if (!message.text().includes('Failed to load resource')) pageErrors.push(`[${name}] ${message.text().slice(0, 200)}`);
  });
  await page.goto(BASE, { waitUntil: 'load' });
  await page.waitForSelector('.lobby', { timeout: 20000 });
  return { context, page, name };
}
async function openFriend(page) {
  await page.click('.lobby-actions .play-btn:not(.is-primary)');
  await page.waitForSelector('.online-entry, .room, .versus.is-online', { timeout: 15000 });
}
const press = (page, selector) => (mobile ? page.tap(selector) : page.click(selector));
const gamesPlayed = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('onecard-player-profile-v2') || '{}').games || 0);

// 방 만들기 · 들어가기까지(준비는 안 함)
async function meet(browser, hostName, guestName, { hostAvatar = null, guestAvatar = null } = {}) {
  const host = await player(browser, hostName, null, hostAvatar);
  const guest = await player(browser, guestName, null, guestAvatar);
  await openFriend(host.page);
  await press(host.page, '.online-entry .entry-col .btn.primary');
  await host.page.waitForSelector('.room .room-code', { timeout: 15000 });
  const code = await host.page.evaluate(() => [...document.querySelectorAll('.room .room-code b')].map((el) => el.textContent).join(''));
  await openFriend(guest.page);
  await guest.page.fill('.online-entry .code-input', code);
  await press(guest.page, '.online-entry .btn.ghost');
  await guest.page.waitForSelector('.room', { timeout: 15000 });
  await host.page.waitForFunction(() => !document.querySelector('.room .btn.primary')?.disabled, null, { timeout: 15000 });
  return { host, guest, code };
}

async function pairUp(browser, hostName, guestName, options = {}) {
  const pair = await meet(browser, hostName, guestName, options);
  await press(pair.host.page, '.room .btn.primary');
  await sleep(400);
  await press(pair.guest.page, '.room .btn.primary');
  await pair.host.page.waitForSelector('.versus.is-online .dice-btn', { timeout: 15000 });
  await pair.guest.page.waitForSelector('.versus.is-online .dice-btn', { timeout: 15000 });
  return pair;
}

// 주사위 — 방장 6 · 손님 1(방장이 먼저) → 두 사람 모두 패 다섯 장
async function rollToGame(pair) {
  diceQueue = [6, 1];
  await press(pair.host.page, '.versus.is-online .dice-btn');
  await sleep(1200);
  await press(pair.guest.page, '.versus.is-online .dice-btn');
  for (const who of [pair.host, pair.guest]) {
    await who.page.waitForFunction(() => !document.querySelector('.versus.is-online') && document.querySelectorAll('.hand .slot').length === 5, null, { timeout: 20000 });
  }
  await pair.host.page.waitForFunction(() => document.querySelector('.game')?.dataset.turn === 'me', null, { timeout: 15000 });
  await sleep(800);
}

// 방장 패를 낼 수 있는 한 장으로 바꿔 두고(가짜 서버 안에서) 방장이 그 카드를 내 판을 끝낸다 — 방장 승
async function hostWins(pair) {
  const room = [...rooms.values()].find((entry) => entry.code === pair.code);
  const top = room.top_card;
  const rank = top.rank === '5' ? '6' : '5';
  hidden.get(room.id).host = [{ id: `${top.suit}-${rank}`, suit: top.suit, rank }];
  room.host_count = 1;
  bump(room);
  await pair.host.page.waitForFunction(() => document.querySelectorAll('.hand .slot').length === 1 && document.querySelector('.hand .slot .card.is-playable'), null, { timeout: 15000 });
  await sleep(600);
  await press(pair.host.page, '.hand .slot .card.is-playable');
}

// 보상 상자 하나 열고 받기 → 결과 판. 상자 없이 결과 판이 바로 뜨면(11-29 고치기 전) false
async function takeBox(page) {
  await page.waitForSelector('.reward-boxes .rb-box:not(:disabled), .result-panel', { timeout: 40000 }).catch(() => {});
  if (!(await page.$('.reward-boxes .rb-box:not(:disabled)'))) {
    await page.waitForSelector('.result-panel', { timeout: 20000 }).catch(() => {});
    return false;
  }
  await sleep(1300);
  await press(page, '.reward-boxes .rb-box[data-slot="1"]');
  await page.waitForSelector('.rb-take', { state: 'visible', timeout: 12000 });
  await sleep(500);
  await press(page, '.rb-take');
  return page.waitForSelector('.result-panel', { timeout: 20000 }).then(() => true, () => false);
}
const resultAction = (page) => page.evaluate(() => {
  const button = document.querySelector('.result-panel .res-actions .btn.primary');
  const note = document.querySelector('.result-panel .res-action-note');
  return { label: button?.textContent || '', hidden: Boolean(button?.hidden), call: Boolean(button?.classList.contains('is-call')), note: note && !note.hidden ? note.textContent : '' };
});
const otherSeatArt = (page) => page.evaluate(() => document.querySelector('.room .seat:not(.is-me) .seat-art')?.getAttribute('src') || '');
const rivalArt = (page) => page.evaluate(() => document.querySelector('.rival-zone .portrait-img')?.getAttribute('src') || '');
const fileOf = (src) => src.split('/').pop();

const server = spawn(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), 'preview', '--outDir', dist, '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: root, stdio: 'ignore', windowsHide: true });
let browser;
try {
  for (let i = 0; i < 80; i += 1) { try { if ((await fetch(BASE)).ok) break; } catch { /* 기다림 */ } await sleep(250); }
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--host-resolver-rules=MAP *.supabase.co 127.0.0.1, MAP supabase.co 127.0.0.1'] });

  // 0) 대기실 모습 — 두 자리가 한 줄(방장 · VS · 손님), 단계 그림은 작게 칸 안에, 화면이 옆으로 넘치지 않음
  //    (11-27 선생님 휴대폰 사진: 569,515점 방장 · 36,280점 손님 — 왕관 · 별 다섯이 84px 로 커져 칸 밖으로, 손님 칸은 아래로 떨어짐)
  {
    const roomHost = await player(browser, 'bella', 569515);
    const roomGuest = await player(browser, '서냇', 36280);
    await openFriend(roomHost.page);
    await press(roomHost.page, '.online-entry .entry-col .btn.primary');
    await roomHost.page.waitForSelector('.room .room-code', { timeout: 15000 });
    const roomCode = await roomHost.page.evaluate(() => [...document.querySelectorAll('.room .room-code b')].map((el) => el.textContent).join(''));
    await openFriend(roomGuest.page);
    await roomGuest.page.fill('.online-entry .code-input', roomCode);
    await press(roomGuest.page, '.online-entry .btn.ghost');
    await roomGuest.page.waitForFunction(() => document.querySelectorAll('.room .seat .seat-rank img').length >= 2, null, { timeout: 15000 });
    const roomLayout = (page) => page.evaluate(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, width: r.width }; };
      const seats = [...document.querySelectorAll('.room .seat')].map(box);
      const icons = [...document.querySelectorAll('.room .seat-rank img')].map(box);
      return {
        seats, view: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth,
        maxIcon: Math.max(...icons.map((icon) => icon.width)),
        inside: icons.every((icon) => seats.some((seat) => icon.left >= seat.left - 0.5 && icon.right <= seat.right + 0.5)),
        texts: [...document.querySelectorAll('.room .seat')].map((el) => el.innerText.replace(/\s+/g, ' ')),
      };
    });
    for (const width of mobile ? [360, 390, 412] : [1280]) {
      if (mobile) await roomGuest.page.setViewportSize({ width, height: 844 });
      await sleep(400);
      const layout = await roomLayout(roomGuest.page);
      const [left, right] = layout.seats;
      check(layout.seats.length === 2 && Math.abs(left.top - right.top) < 1 && left.right < right.left, `[${width}] 대기실 두 자리가 한 줄 — ${JSON.stringify(layout.seats.map((seat) => [Math.round(seat.left), Math.round(seat.right), Math.round(seat.top)]))}`);
      check(layout.maxIcon <= 26 && layout.inside, `[${width}] 단계 그림은 작게(가장 큰 ${Math.round(layout.maxIcon)}px) 칸 안에`);
      check(layout.scroll <= layout.view, `[${width}] 화면이 옆으로 넘치지 않음(${layout.scroll} / ${layout.view})`);
      check(layout.texts[0].includes('569,515점') && layout.texts[1].includes('36,280점') && layout.texts.every((text) => text.includes('준비 전')), `[${width}] 점수 · 준비 상태 — ${layout.texts.join(' | ')}`);
      await roomGuest.page.screenshot({ path: path.join(SHOTS, `${tag}-online-room-${width}.png`) });
    }
    await press(roomGuest.page, '.room .btn.primary');
    await roomHost.page.waitForFunction(() => document.querySelector('.room .seat.is-ready .seat-state')?.textContent === '준비 완료', null, { timeout: 15000 });
    await sleep(300);
    await roomHost.page.screenshot({ path: path.join(SHOTS, `${tag}-online-room-ready.png`) });
    check(true, '손님이 준비하면 방장 화면의 손님 칸에 준비 완료');
    await roomHost.context.close();
    await roomGuest.context.close();
  }

  // 1 ~ 3) 같은 눈 → 다시 굴리기 → 다시 들어와도 켜짐 → 게임 시작
  const first = await pairUp(browser, '장미여왕', '케로로');
  diceQueue = [4, 4, 2, 5];
  await press(first.host.page, '.versus.is-online .dice-btn');
  await sleep(1400);
  const hostWaiting = await diceState(first.host.page);
  check(hostWaiting?.disabled === true && hostWaiting.mine === '4', `굴린 사람은 상대를 기다림(단추 잠김 · 내 눈 4) — ${JSON.stringify(hostWaiting)}`);
  check(hostWaiting?.back === true, '주사위 화면에 나가기 단추가 있음');
  await press(first.guest.page, '.versus.is-online .dice-btn');
  await sleep(1600);
  const tieHost = await diceState(first.host.page);
  const tieGuest = await diceState(first.guest.page);
  await first.host.page.screenshot({ path: path.join(SHOTS, `${tag}-online-dice-tie.png`) });
  check(tieHost && !tieHost.disabled && tieHost.text === '다시 굴리기', `같은 눈 — 방장 「다시 굴리기」 켜짐 — ${JSON.stringify(tieHost)}`);
  check(tieGuest && !tieGuest.disabled && tieGuest.text === '다시 굴리기', `같은 눈 — 손님 「다시 굴리기」 켜짐 — ${JSON.stringify(tieGuest)}`);
  // 다시 들어오기(앱을 나갔다 들어옴) — 같은 방 · 같은 눈 화면, 단추가 켜져 있어야
  await first.host.page.reload({ waitUntil: 'load' });
  await first.host.page.waitForSelector('.lobby', { timeout: 20000 });
  await openFriend(first.host.page);
  await first.host.page.waitForSelector('.versus.is-online .dice-btn', { timeout: 15000 });
  await sleep(1600);
  const back = await diceState(first.host.page);
  check(back && !back.disabled && back.text === '다시 굴리기', `다시 들어와도 「다시 굴리기」 켜짐 — ${JSON.stringify(back)}`);
  await press(first.host.page, '.versus.is-online .dice-btn');
  await sleep(1600);
  const rerollHost = await diceState(first.host.page);
  const rerollGuest = await diceState(first.guest.page);
  check(rerollHost?.disabled === true && rerollHost.mine === '2' && !rerollHost.theirs, `다시 굴린 방장은 기다림(내 눈 2 · 상대 눈 지워짐) — ${JSON.stringify(rerollHost)}`);
  check(rerollGuest && !rerollGuest.disabled && !rerollGuest.mine && rerollGuest.theirs === '2', `손님은 새로 굴릴 수 있음(내 눈 지워짐 · 상대 2) — ${JSON.stringify(rerollGuest)}`);
  await press(first.guest.page, '.versus.is-online .dice-btn');
  for (const who of [first.host, first.guest]) {
    const started = await who.page.waitForFunction(() => !document.querySelector('.versus.is-online') && document.querySelectorAll('.hand .slot').length === 5, null, { timeout: 20000 }).then(() => true, () => false);
    check(started, `${who.name}: 주사위가 끝나고 게임 시작(패 다섯 장)`);
  }
  await first.guest.page.screenshot({ path: path.join(SHOTS, `${tag}-online-dice-started.png`) });
  await first.host.context.close();
  await first.guest.context.close();

  // 4) 주사위 화면에서 나가기
  const second = await pairUp(browser, '장미여왕', '쿠로미');
  const gamesBefore = await gamesPlayed(second.host.page);
  await second.guest.page.screenshot({ path: path.join(SHOTS, `${tag}-online-dice-screen.png`) });
  await press(second.guest.page, '.versus.is-online .dice-top .icon-btn');
  await second.guest.page.waitForSelector('.modal-card.is-confirm', { timeout: 8000 });
  await sleep(500); // 창이 다 나타난 뒤 찍기
  await second.guest.page.screenshot({ path: path.join(SHOTS, `${tag}-online-dice-leave-confirm.png`) });
  await press(second.guest.page, '.modal-card.is-confirm .btn.primary');
  const guestLobby = await second.guest.page.waitForSelector('.lobby', { timeout: 15000 }).then(() => true, () => false);
  check(guestLobby, '나간 사람은 로비로');
  const hostLobby = await second.host.page.waitForSelector('.lobby', { timeout: 15000 }).then(() => true, () => false);
  const hostToast = await second.host.page.evaluate(() => document.querySelector('.toast')?.textContent || '');
  check(hostLobby && hostToast.includes('상대가 방을 나갔어요'), `남은 사람은 알림 뒤 로비로(알림 「${hostToast}」)`);
  check(!(await second.host.page.$('.result-panel')), '남은 사람에게 승리 · 결과 판이 뜨지 않음');
  check((await gamesPlayed(second.host.page)) === gamesBefore, '판수 · 승패 기록이 늘지 않음');
  check([...rooms.values()].every((room) => room.code !== second.code), '방이 정리됨(방장이 나가며 지움)');
  check(leaked.length === 0, `모르는 요청 없음${leaked.length ? ` — ${leaked.join(', ')}` : ''}`);
  await second.host.context.close();
  await second.guest.context.close();

  // 5) 상대 캐릭터 · 채팅 · 판 끝 상자 · 재대결 알림(11-29 선생님 — 상대가 보는 내 캐릭터가 다름 · 재대결 신청을 알아보기 힘듦 · 끝나고 상자가 안 나옴 · 채팅)
  //    방장 장미여왕 = 마이멜로디(닉네임으로 고르면 폼폼푸린) · 손님 케로로 = 시나모롤(닉네임으로 고르면 망그러진 곰)
  {
    newSql = true;
    const pair = await meet(browser, '장미여왕', '케로로', { hostAvatar: 'avatar-mymelody', guestAvatar: 'avatar-cinnamoroll' });
    const { host, guest } = pair;
    await host.page.waitForFunction(() => document.querySelector('.room .seat:not(.is-me) .seat-art')?.getAttribute('src')?.includes('char-cinnamoroll'), null, { timeout: 10000 }).catch(() => {});
    await guest.page.waitForFunction(() => document.querySelector('.room .seat:not(.is-me) .seat-art')?.getAttribute('src')?.includes('char-mymelody'), null, { timeout: 10000 }).catch(() => {});
    const hostSees = await otherSeatArt(host.page);
    const guestSees = await otherSeatArt(guest.page);
    check(hostSees.includes('char-cinnamoroll'), `대기실 — 방장 화면의 손님 = 손님이 장착한 시나모롤(${fileOf(hostSees)})`);
    check(guestSees.includes('char-mymelody'), `대기실 — 손님 화면의 방장 = 방장이 장착한 마이멜로디(${fileOf(guestSees)})`);
    // 대기실 채팅 — Enter 로 보내기 · 상대 기록에 이름과 함께
    const roomChatShown = await guest.page.waitForSelector('.room .chat-input', { timeout: 10000 }).then(() => true, () => false);
    check(roomChatShown, '친구가 들어오면 대기실에 채팅 칸');
    if (roomChatShown) {
      await guest.page.fill('.room .chat-input', '안녕 준비해!');
      await guest.page.press('.room .chat-input', 'Enter');
      const roomChat = await host.page.waitForFunction(() => [...document.querySelectorAll('.room .chat-line')].some((line) => line.textContent.includes('케로로') && line.textContent.includes('안녕 준비해!')), null, { timeout: 10000 }).then(() => true, () => false);
      check(roomChat, '대기실 채팅 — 손님이 Enter 로 보낸 말이 방장 기록에(이름과 함께)');
      check((await guest.page.inputValue('.room .chat-input')) === '', '보낸 뒤 쓰는 칸이 비워짐');
      // 못 보내면(서버가 거절) 알림 · 쓴 글이 되살아남
      await guest.page.fill('.room .chat-input', '거절 시험');
      await guest.page.press('.room .chat-input', 'Enter');
      const restored = await guest.page.waitForFunction(() => document.querySelector('.room .chat-input')?.value === '거절 시험', null, { timeout: 8000 }).then(() => true, () => false);
      const refusal = await guest.page.evaluate(() => document.querySelector('.toast')?.textContent || '');
      check(restored && refusal.includes('천천히'), `못 보내면 알림(${refusal}) · 쓴 글이 되살아남`);
      await guest.page.fill('.room .chat-input', '');
      // 쓰는 중에 판이 와도(손님 준비 → 대기실 다시 그림) 쓰던 글 · 입력 칸이 그대로
      await host.page.click('.room .chat-input');
      await host.page.keyboard.type('잠깐만');
      await press(guest.page, '.room .btn.primary');
      await host.page.waitForFunction(() => document.querySelector('.room .seat:not(.is-me)')?.classList.contains('is-ready'), null, { timeout: 10000 });
      const kept = await host.page.evaluate(() => { const input = document.querySelector('.room .chat-input'); return { value: input?.value, focused: document.activeElement === input }; });
      check(kept.value === '잠깐만' && kept.focused, `대기실이 다시 그려져도 쓰던 글 · 입력 칸 그대로 — ${JSON.stringify(kept)}`);
      await host.page.click('.room .chat-send');
      const replied = await guest.page.waitForFunction(() => [...document.querySelectorAll('.room .chat-line')].some((line) => line.textContent.includes('장미여왕') && line.textContent.includes('잠깐만')), null, { timeout: 10000 }).then(() => true, () => false);
      check(replied, '보내기 단추로도 보냄 · 손님 기록에');
      await sleep(300);
      await host.page.screenshot({ path: path.join(SHOTS, `${tag}-online-room-chat.png`) });
    } else await press(guest.page, '.room .btn.primary'); // 채팅이 없으면 준비만
    // 게임 — 게임판 상대 얼굴도 장착한 캐릭터
    await press(host.page, '.room .btn.primary');
    await host.page.waitForSelector('.versus.is-online .dice-btn', { timeout: 15000 });
    await guest.page.waitForSelector('.versus.is-online .dice-btn', { timeout: 15000 });
    await rollToGame(pair);
    const hostRival = await rivalArt(host.page);
    const guestRival = await rivalArt(guest.page);
    check(hostRival.includes('char-cinnamoroll') && guestRival.includes('char-mymelody'), `게임판 상대 얼굴 = 상대가 장착한 캐릭터(방장 화면 ${fileOf(hostRival)} · 손님 화면 ${fileOf(guestRival)})`);
    check((await host.page.textContent('.emote-toggle')) === '채팅', '반응 단추가 채팅 단추로');
    // 게임 중 채팅(11-29 선생님 「게임 중에도 작게라도 보이게 · 채팅창이 너무 커서」) — 채팅 단추 아래 최근 세 마디가 늘 보이고,
    // 누르면 그 자리에서 펴져 쓰는 칸 · 스티커 한 줄이 붙는다. 손님이 보냄 → 방장 화면 상대 말풍선 · 세 마디에 한 줄(보이므로 단추 숫자는 없음)
    const feedBefore = await guest.page.evaluate(() => [...document.querySelectorAll('.chat-dock .chat-feed:not([hidden]) .chat-feed-line')].map((line) => line.textContent));
    check(feedBefore.length === 2, `게임판 채팅 줄 — 대기실에서 주고받은 말이 창을 안 열어도 보임(${feedBefore.length}줄: ${feedBefore.join(' / ')})`);
    await press(guest.page, '.emote-toggle');
    const gameChat = await guest.page.waitForSelector('.chat-dock.is-open .sticker-picker .chat-input', { timeout: 5000 }).then(() => true, () => false);
    check(gameChat, '채팅 단추를 누르면 그 자리에서 펴져 쓰는 칸이 붙음');
    if (gameChat) {
      await guest.page.fill('.sticker-picker .chat-input', '어디 한번 해 봐');
      await guest.page.press('.sticker-picker .chat-input', 'Enter');
      const bubble = await host.page.waitForFunction(() => document.querySelector('.rival-zone .bubble.is-on')?.textContent.includes('어디 한번 해 봐'), null, { timeout: 10000 }).then(() => true, () => false);
      const hostFeed = await host.page.evaluate(() => [...document.querySelectorAll('.chat-dock .chat-feed:not([hidden]) .chat-feed-line')].map((line) => line.textContent));
      const badge = await host.page.evaluate(() => { const toggle = document.querySelector('.emote-toggle'); return toggle?.classList.contains('has-unread') ? toggle.dataset.unread : ''; });
      check(bubble, '게임 중 채팅 — 방장 화면 상대 얼굴 옆 말풍선에 손님 말');
      check(hostFeed.length === 3 && hostFeed.at(-1).includes('어디 한번 해 봐') && !badge, `방장 게임판 채팅 줄 맨 아래에 새 말 · 보이므로 단추 숫자 없음(${hostFeed.join(' / ')} · 숫자 ${badge || '없음'})`);
      // 편 창 크기 — 스티커 두 줄 · 기록 · 쓰는 칸이던 것을 세 마디 · 쓰는 칸 · 스티커 한 줄로(휴대폰 탁자를 덜 덮게)
      const openBox = await guest.page.evaluate(() => { const box = document.querySelector('.chat-dock.is-open').getBoundingClientRect(); return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height, view: innerWidth }; });
      check(openBox.height <= 190 && openBox.left >= 0 && openBox.right <= openBox.view, `편 채팅 창이 작고 화면 안(높이 ${Math.round(openBox.height)}px · 왼쪽 ${Math.round(openBox.left)} · 오른쪽 ${Math.round(openBox.right)}/${openBox.view})`);
      await sleep(300);
      await guest.page.screenshot({ path: path.join(SHOTS, `${tag}-online-game-chat.png`) });
      await host.page.screenshot({ path: path.join(SHOTS, `${tag}-online-game-bubble.png`) });
    }
    await press(guest.page, '.emote-toggle');
    // 접힌 세 마디 — 상대 카드 · 더미 · 덱을 가리지 않고, 누르면 다시 펴짐
    const feedBox = await guest.page.evaluate(() => {
      const rect = (selector) => { const el = document.querySelector(selector); if (!el) return null; const box = el.getBoundingClientRect(); return { left: box.left, right: box.right, top: box.top, bottom: box.bottom }; };
      const overlap = (a, b) => Boolean(a && b) && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      const feed = rect('.chat-dock .chat-feed');
      const cards = [...document.querySelectorAll('.rival-hand .card, .rival-card')].map((el) => { const box = el.getBoundingClientRect(); return { left: box.left, right: box.right, top: box.top, bottom: box.bottom }; });
      return { feed, view: innerWidth, open: Boolean(document.querySelector('.chat-dock.is-open')), hitsPile: overlap(feed, rect('.pile-area')), hitsRivalCards: cards.some((card) => overlap(feed, card)), hitsRivalWho: overlap(feed, rect('.rival-zone .who')) };
    });
    check(feedBox.feed && !feedBox.open && feedBox.feed.left >= 0 && feedBox.feed.right <= feedBox.view && !feedBox.hitsPile && !feedBox.hitsRivalCards && !feedBox.hitsRivalWho, `접힌 채팅 줄이 화면 안 · 더미 · 상대 카드 · 상대 이름을 안 가림 ${JSON.stringify(feedBox)}`);
    await guest.page.screenshot({ path: path.join(SHOTS, `${tag}-online-game-feed.png`) });
    await press(guest.page, '.chat-dock .chat-feed');
    check(Boolean(await guest.page.$('.chat-dock.is-open .chat-input')), '채팅 줄을 눌러도 채팅 창이 펴짐');
    await press(guest.page, '.emote-toggle');
    // 판 끝 — 방장 승 → 두 사람 모두 보상 상자 → 결과 판(상자 줄)
    await hostWins(pair);
    const hostBox = await takeBox(host.page);
    const guestBox = await takeBox(guest.page);
    check(hostBox && guestBox, `친구 대전이 끝나면 보상 상자(방장 ${hostBox} · 손님 ${guestBox})`);
    check(Boolean(await host.page.$('.result-panel .res-row.is-box')) && Boolean(await guest.page.$('.result-panel .res-row.is-box')), '결과 판에 보상 상자 줄(두 사람 모두)');
    // 재대결 — 손님이 신청 → 방장: 알림 · 「재대결 받기」 빛남 / 손님: 「재대결 신청 취소」 · 기다림 알림
    await press(guest.page, '.result-panel .res-actions .btn.primary');
    await host.page.waitForFunction(() => document.querySelector('.result-panel .res-action-note:not([hidden])')?.textContent.includes('재대결을 신청했어요'), null, { timeout: 10000 }).catch(() => {});
    const hostAction = await resultAction(host.page);
    const guestAction = await resultAction(guest.page);
    check(hostAction.note === '케로로가 재대결을 신청했어요' && hostAction.label === '재대결 받기' && hostAction.call, `방장 결과 판 — 상대 신청 알림 · 재대결 받기 빛남 ${JSON.stringify(hostAction)}`);
    check(guestAction.label === '재대결 신청 취소' && guestAction.note.includes('재대결을 신청했어요'), `손님 결과 판 — 재대결 신청 취소 · 기다림 알림 ${JSON.stringify(guestAction)}`);
    await sleep(400);
    await host.page.screenshot({ path: path.join(SHOTS, `${tag}-online-rematch-asked.png`) });
    await guest.page.screenshot({ path: path.join(SHOTS, `${tag}-online-rematch-waiting.png`) });
    // 결과 화면 채팅 — 결과 판 오른쪽 위 채팅 단추로 판 안에 채팅 칸(승리 장면 막이 게임판을 덮어 상대 칸 단추는 못 누름)
    const resultChat = Boolean(await host.page.$('.result-panel .res-corner'));
    check(resultChat, '결과 판에 채팅 단추');
    if (resultChat) {
      await press(host.page, '.result-panel .res-corner');
      await host.page.waitForSelector('.result-panel .chat-input', { timeout: 5000 });
      const reachable = await host.page.evaluate(() => { const input = document.querySelector('.result-panel .chat-input'); const rect = input.getBoundingClientRect(); return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === input && document.activeElement === input; });
      check(reachable, '결과 판 채팅 칸이 가리지 않고 바로 쓸 수 있음(입력 칸에 커서)');
      const lines = await host.page.evaluate(() => document.querySelectorAll('.result-panel .chat-line').length);
      check(lines === 3, `대기실 · 게임 중 주고받은 말이 결과 판 채팅 기록에 그대로(${lines}줄)`);
      await host.page.keyboard.type('좋아 한 판 더');
      await host.page.keyboard.press('Enter');
      const guestUnread = await guest.page.waitForFunction(() => document.querySelector('.result-panel .res-corner.has-unread')?.dataset.unread === '1', null, { timeout: 10000 }).then(() => true, () => false);
      check(guestUnread, '결과 화면 — 방장 말이 오면 손님 결과 판 채팅 단추에 1');
      await sleep(300);
      await host.page.screenshot({ path: path.join(SHOTS, `${tag}-online-result-chat.png`) });
      await guest.page.screenshot({ path: path.join(SHOTS, `${tag}-online-result-unread.png`) });
      await press(host.page, '.result-panel .res-corner');
      check(!(await host.page.$('.result-panel .chat')), '채팅 단추를 다시 누르면 채팅 칸이 접힘');
    }
    // 방장이 받기 → 둘 다 주사위
    await press(host.page, '.result-panel .res-actions .btn.primary');
    const hostDice = await host.page.waitForSelector('.versus.is-online .dice-btn', { timeout: 15000 }).then(() => true, () => false);
    const guestDice = await guest.page.waitForSelector('.versus.is-online .dice-btn', { timeout: 15000 }).then(() => true, () => false);
    check(hostDice && guestDice, '재대결을 받으면 두 사람 모두 주사위로');
    await host.context.close();
    await guest.context.close();
  }

  // 6) 결과 화면에서 방장이 나가면(서버가 방을 지움) — 손님 결과 판에 알림 · 재대결 단추 숨김
  {
    newSql = true;
    const pair = await pairUp(browser, '장미여왕', '쿠로미');
    await rollToGame(pair);
    await hostWins(pair);
    await takeBox(pair.host.page);
    await takeBox(pair.guest.page);
    await press(pair.host.page, '.result-panel .res-actions .btn.ghost');
    await pair.host.page.waitForSelector('.lobby', { timeout: 15000 });
    await pair.guest.page.waitForFunction(() => document.querySelector('.result-panel .res-action-note:not([hidden])')?.textContent.includes('상대가 방을 나갔어요'), null, { timeout: 15000 }).catch(() => {});
    const guestAction = await resultAction(pair.guest.page);
    check(guestAction.note === '상대가 방을 나갔어요' && guestAction.hidden, `방장이 나가면 손님 결과 판 — 알림 · 재대결 단추 숨김 ${JSON.stringify(guestAction)}`);
    await sleep(300);
    await pair.guest.page.screenshot({ path: path.join(SHOTS, `${tag}-online-result-host-left.png`) });
    await press(pair.guest.page, '.result-panel .res-actions .btn.ghost');
    check(await pair.guest.page.waitForSelector('.lobby', { timeout: 15000 }).then(() => true, () => false), '손님도 로비로 나감');
    await pair.host.context.close();
    await pair.guest.context.close();
  }

  // 7) SQL 을 넣기 전 서버 — 예전처럼 닉네임으로 정한 모습 · 채팅 없이 반응만 · 상자 · 재대결은 그대로.
  //    결과 화면에서 손님이 나가면 방장 결과 판에 알림 · 대기실로(같은 방 코드)
  {
    newSql = false;
    const pair = await meet(browser, '장미여왕', '케로로', { hostAvatar: 'avatar-mymelody', guestAvatar: 'avatar-cinnamoroll' });
    await sleep(800);
    const hostSees = await otherSeatArt(pair.host.page);
    const guestSees = await otherSeatArt(pair.guest.page);
    check(hostSees.includes('char-mangom') && guestSees.includes('char-pompompurin'), `SQL 전 — 상대 모습은 예전처럼 닉네임으로(방장 화면 ${fileOf(hostSees)} · 손님 화면 ${fileOf(guestSees)})`);
    check(!(await pair.host.page.$('.room .chat')) && !(await pair.guest.page.$('.room .chat')), 'SQL 전 — 대기실에 채팅 칸 없음');
    await press(pair.host.page, '.room .btn.primary');
    await sleep(400);
    await press(pair.guest.page, '.room .btn.primary');
    await pair.host.page.waitForSelector('.versus.is-online .dice-btn', { timeout: 15000 });
    await pair.guest.page.waitForSelector('.versus.is-online .dice-btn', { timeout: 15000 });
    await rollToGame(pair);
    check((await pair.host.page.textContent('.emote-toggle')) === '반응', 'SQL 전 — 게임판 단추는 반응 그대로');
    await hostWins(pair);
    const boxes = [await takeBox(pair.host.page), await takeBox(pair.guest.page)];
    check(boxes.every(Boolean), 'SQL 전에도 친구 대전 상자(화면에서 정함)');
    await press(pair.guest.page, '.result-panel .res-actions .btn.primary');
    const asked = await pair.host.page.waitForFunction(() => document.querySelector('.result-panel .res-action-note:not([hidden])')?.textContent === '케로로가 재대결을 신청했어요', null, { timeout: 10000 }).then(() => true, () => false);
    check(asked, 'SQL 전에도 재대결 신청 알림(서버의 준비 표시로)');
    await press(pair.guest.page, '.result-panel .res-actions .btn.ghost');
    await pair.guest.page.waitForSelector('.lobby', { timeout: 15000 });
    await pair.host.page.waitForFunction(() => document.querySelector('.result-panel .res-action-note:not([hidden])')?.textContent.includes('상대가 방을 나갔어요'), null, { timeout: 15000 }).catch(() => {});
    const hostAction = await resultAction(pair.host.page);
    check(hostAction.label === '대기실로' && !hostAction.hidden && hostAction.note.includes('같은 방 코드로'), `손님이 나가면 방장 결과 판 — 알림 · 대기실로 ${JSON.stringify(hostAction)}`);
    check(Boolean(await pair.host.page.$('.result-panel')), '결과 판은 그대로(누르기 전에는 대기실로 바뀌지 않음)');
    await sleep(300);
    await pair.host.page.screenshot({ path: path.join(SHOTS, `${tag}-online-result-guest-left.png`) });
    await press(pair.host.page, '.result-panel .res-actions .btn.primary');
    const backRoom = await pair.host.page.waitForFunction((code) => document.querySelector('.room .seat:not(.is-me) .seat-name')?.textContent === '친구를 기다리는 중'
      && [...document.querySelectorAll('.room .room-code b')].map((el) => el.textContent).join('') === code, pair.code, { timeout: 10000 }).then(() => true, () => false);
    check(backRoom, '대기실로 — 같은 방 코드로 새 친구를 기다림');
    check(!(await pair.host.page.$('.game')), '대기실로 가면 게임판은 걷힘');
    await pair.host.context.close();
    await pair.guest.context.close();
    newSql = true;
  }
  check(leaked.length === 0, `끝까지 모르는 요청 없음${leaked.length ? ` — ${leaked.join(', ')}` : ''}`);
  check(pageErrors.length === 0, `화면 · 콘솔 오류 없음${pageErrors.length ? ` — ${pageErrors.slice(0, 5).join(' | ')}` : ''}`);
} finally {
  await browser?.close();
  server.kill();
}
const failed = results.filter((result) => !result.ok);
console.log(`서버가 거절한 요청: ${rpcErrors.join(', ') || '없음'}`);
console.log(failed.length ? `[${tag}] 친구와 대전 주사위 시험 실패 ${failed.length}개 / ${results.length}개` : `[${tag}] 친구와 대전 주사위 시험 통과 ${results.length}개`);
process.exitCode = failed.length ? 1 : 0;
