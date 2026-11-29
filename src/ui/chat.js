// 친구와 대전 채팅 — 한 줄(40자까지) 보내기 · 주고받은 말 기록(11-29 선생님 「채팅을 할 수 있게 하면 좋을 듯」)
// 칸 하나를 만들어 두고 대기실 · 게임판(채팅 창)으로 옮겨 붙인다 — 화면이 바뀌어도 기록과 쓰던 글이 그대로 남는다
import { h } from './dom.js';

export const CHAT_MAX = 40; // 서버(onecard_send_chat)와 같은 길이
const KEEP = 30;
const FEED = 3; // 게임판 작은 채팅 줄 — 최근 세 마디

export function createChat({ onSend }) {
  const empty = h('li.chat-empty', {}, '주고받은 말이 여기에 남아요');
  const log = h('ol.chat-log', { 'aria-label': '채팅 기록' }, empty);
  const input = h('input.text-input.chat-input', { type: 'text', maxlength: String(CHAT_MAX), placeholder: '한마디 보내기', autocomplete: 'off', enterkeyhint: 'send', 'aria-label': '채팅에 쓸 말' });
  const send = h('button.btn.ghost.chat-send', { type: 'button', onClick: () => submit() }, '보내기');
  const el = h('section.chat', { 'aria-label': '채팅' }, log, h('div.chat-row', {}, input, send));
  // 게임 중에도 보이는 최근 세 마디(11-29 선생님 「게임 하고 있는 중간에도 채팅이 작게라도 보이게」) — 기록을 옮겨 적은 것이라 읽어 주기는 기록 · 말풍선이 한다
  const feed = h('div.chat-feed', { 'aria-hidden': 'true', hidden: true });
  const seen = new Set();
  let sending = false;

  // 한글을 조합하는 중의 Enter 는 글자를 확정하는 것이라 보내지 않는다(그때 보내면 마지막 글자가 한 번 더 남았다)
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  });

  // 누르는 즉시 칸을 비우고, 못 보냈으면(서버가 거절 · 연결 끊김) 쓴 글을 되살린다
  async function submit() {
    const text = input.value.trim().replace(/\s+/g, ' ');
    if (!text || sending) return;
    sending = true;
    send.disabled = true;
    input.value = '';
    try {
      if (!(await onSend(text)) && !input.value) input.value = text;
    } finally {
      sending = false;
      send.disabled = false;
    }
  }

  // 한 줄 더하기 — 같은 말(내가 보낸 말이 실시간으로 한 번 더 옴)이면 false
  function add({ id, mine, name, text }) {
    if (id != null) {
      if (seen.has(String(id))) return false;
      seen.add(String(id));
    }
    empty.remove();
    log.append(h(`li.chat-line${mine ? '.is-me' : ''}`, {}, h('b', {}, mine ? '나' : name), h('span', {}, text)));
    while (log.children.length > KEEP) log.firstElementChild.remove();
    log.scrollTop = log.scrollHeight;
    feed.append(h(`p.chat-feed-line${mine ? '.is-me' : ''}`, {}, h('b', {}, mine ? '나' : name), h('span', {}, text)));
    while (feed.children.length > FEED) feed.firstElementChild.remove();
    feed.hidden = false;
    return true;
  }

  // 옮겨 붙이면 스크롤이 맨 위로 돌아가므로 붙인 뒤 맨 아래(가장 최근 말)로
  const scrollEnd = () => { log.scrollTop = log.scrollHeight; };

  return { el, input, add, scrollEnd, feed };
}
