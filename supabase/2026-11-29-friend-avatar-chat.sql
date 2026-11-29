-- ONE! 친구와 대전 — 상대 화면에 내 캐릭터 · 채팅 · 점수 상한(11-29)
-- 넣는 법: Supabase 대시보드 → SQL Editor → New query → 이 파일 전체를 붙여 넣고 Run
--   여러 번 넣어도 괜찮다(있으면 고쳐 쓰기만 한다). 점수 기록(onecard_profiles)과 방 · 패는 건드리지 않는다(지우는 것은 채팅 줄뿐)
--   넣기 전에도 게임은 그대로 돈다 — 상대 캐릭터는 예전처럼 닉네임으로 정한 모습, 채팅 단추는 안 보임
-- 들어 있는 것
--   1) 상대 화면에 내가 장착한 캐릭터가 보이게 — 방 표에 캐릭터 칸 둘 + 정하는 함수 + 판 보기에 캐릭터
--      (전에는 서버가 캐릭터를 몰라 상대 화면이 닉네임으로 캐릭터를 골랐다 — 내 화면과 상대 화면의 내 캐릭터가 달랐음)
--   2) 채팅 — 한 줄(40자까지)을 보내면 사건 표(onecard_events)에 chat 으로 잠깐 남아 실시간으로 상대에게 간다(한 사람이 0.8초에 한 번까지)
--      판 보기의 마지막 사건(lastEvent)에는 채팅을 넣지 않는다(채팅이 끼어 카드 내는 연출을 건너뛰지 않게)
--      채팅은 보관하지 않는다(11-29 선생님 「그 판 끝나면 채팅 내용은 삭제」) — 방 상태가 바뀔 때(판 시작 · 판 끝 · 재대결 · 손님 나감)
--      그 방 채팅을 지우고, 판 중간에 창을 닫아 끝나지 않은 방의 채팅은 하루 한 번 휴면 막기 예약 때 지운다
--   3) 상대에게 보이는 점수 상한 999,999 → 99,999,999(100만 점을 넘은 사람이 상대 화면에 왕관 4단계로 보였다)

-- 1) 캐릭터 칸 — 비어 있으면(아직 안 정함 · 옛 화면) 상대 화면은 닉네임으로 정한 모습
alter table public.onecard_rooms add column if not exists host_avatar text;
alter table public.onecard_rooms add column if not exists guest_avatar text;

-- 손님이 바뀌면(나감 · 새 손님) 손님 캐릭터를 비운다 — 새 손님이 제 캐릭터를 정하기 전까지 앞 손님 캐릭터가 보이지 않게
create or replace function public.onecard_clear_guest_avatar()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.guest_id is distinct from old.guest_id then
    new.guest_avatar := null;
  end if;
  return new;
end;
$$;

drop trigger if exists onecard_clear_guest_avatar on public.onecard_rooms;
create trigger onecard_clear_guest_avatar
before update of guest_id on public.onecard_rooms
for each row execute function public.onecard_clear_guest_avatar();

-- 이름이 avatar- 로 시작하면 받는다(캐릭터가 늘어도 다시 넣지 않아도 됨). 모르는 이름은 화면이 닉네임으로 정한 모습으로 그린다
create or replace function public.onecard_set_avatar(p_room_id uuid, p_avatar text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.onecard_rooms%rowtype;
  v_seat smallint;
  v_avatar text := p_avatar;
begin
  if v_avatar is null or v_avatar !~ '^avatar-[a-z0-9-]{1,48}$' then
    v_avatar := null;
  end if;
  select * into v_room from public.onecard_rooms where id = p_room_id for update;
  if not found or (v_room.host_id <> v_uid and v_room.guest_id is distinct from v_uid) then raise exception 'ROOM_NOT_FOUND'; end if;
  v_seat := case when v_room.host_id = v_uid then 0 else 1 end;
  update public.onecard_rooms
  set host_avatar = case when v_seat = 0 then v_avatar else host_avatar end,
      guest_avatar = case when v_seat = 1 then v_avatar else guest_avatar end,
      updated_at = now(), version = version + 1
  where id = p_room_id;
  return public.onecard_get_view(p_room_id);
end;
$$;

-- 판 보기 — 2026-06-30 판 그대로에 캐릭터(avatar) · 채팅 됨(chat) 을 더하고, 마지막 사건에서 채팅을 뺐다
create or replace function public.onecard_get_view(p_room_id uuid)
returns jsonb
language plpgsql security definer stable
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.onecard_rooms%rowtype;
  v_state public.onecard_private_state%rowtype;
  v_seat smallint;
  v_hand jsonb;
  v_event jsonb;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  select * into v_room from public.onecard_rooms where id = p_room_id;
  if not found or (v_room.host_id <> v_uid and v_room.guest_id is distinct from v_uid) then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  v_seat := case when v_room.host_id = v_uid then 0 else 1 end;
  select * into v_state from public.onecard_private_state where room_id = p_room_id;
  v_hand := case when v_seat = 0 then v_state.host_hand else v_state.guest_hand end;

  select jsonb_build_object(
    'id', e.id,
    'eventType', e.event_type,
    'actorSeat', e.actor_seat,
    'payload', e.payload,
    'createdAt', e.created_at
  ) into v_event
  from public.onecard_events e
  where e.room_id = p_room_id and e.event_type <> 'chat'
  order by e.id desc limit 1;

  return jsonb_build_object(
    'roomId', v_room.id,
    'code', v_room.code,
    'status', v_room.status,
    'mySeat', v_seat,
    'version', v_room.version,
    'roundNo', v_room.round_no,
    'bonusMultiplier', v_room.bonus_multiplier,
    'currentSeat', v_room.current_seat,
    'activeSuit', v_room.active_suit,
    'attackCount', v_room.attack_count,
    'freePlay', v_room.free_play,
    'topCard', v_room.top_card,
    'drawCount', coalesce(jsonb_array_length(v_state.draw_pile), 0),
    'winnerSeat', v_room.winner_seat,
    'diceTie', v_room.dice_tie,
    'chat', true,
    'host', jsonb_build_object(
      'nickname', v_room.host_nickname,
      'ready', v_room.host_ready,
      'die', v_room.host_die,
      'count', v_room.host_count,
      'wins', v_room.host_wins,
      'rating', v_room.host_rating,
      'cardBack', v_room.host_card_back,
      'avatar', v_room.host_avatar,
      'connected', v_room.host_last_seen > now() - interval '35 seconds'
    ),
    'guest', case when v_room.guest_id is null then null else jsonb_build_object(
      'nickname', v_room.guest_nickname,
      'ready', v_room.guest_ready,
      'die', v_room.guest_die,
      'count', v_room.guest_count,
      'wins', v_room.guest_wins,
      'rating', v_room.guest_rating,
      'cardBack', v_room.guest_card_back,
      'avatar', v_room.guest_avatar,
      'connected', v_room.guest_last_seen > now() - interval '35 seconds'
    ) end,
    'myHand', coalesce(v_hand, '[]'::jsonb),
    'lastEvent', v_event
  );
end;
$$;

-- 2) 채팅 — 줄바꿈 · 탭 같은 제어 글자와 겹친 빈칸은 빈칸 하나로, 앞뒤 빈칸은 떼고 40자까지. 손님이 있어야 보낼 수 있다
create or replace function public.onecard_send_chat(p_room_id uuid, p_text text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.onecard_rooms%rowtype;
  v_seat smallint;
  v_text text := trim(regexp_replace(coalesce(p_text, ''), '[[:cntrl:][:space:]]+', ' ', 'g'));
  v_id bigint;
begin
  v_text := trim(left(v_text, 40));
  if char_length(v_text) = 0 then raise exception 'CHAT_EMPTY'; end if;
  select * into v_room from public.onecard_rooms where id = p_room_id;
  if not found or (v_room.host_id <> v_uid and v_room.guest_id is distinct from v_uid) then raise exception 'ROOM_NOT_FOUND'; end if;
  if v_room.guest_id is null then raise exception 'WAITING_FOR_GUEST'; end if;
  v_seat := case when v_room.host_id = v_uid then 0 else 1 end;
  if exists (
    select 1 from public.onecard_events
    where room_id = p_room_id and actor_seat = v_seat and event_type = 'chat'
      and created_at > now() - interval '800 milliseconds'
  ) then raise exception 'CHAT_RATE_LIMIT'; end if;
  insert into public.onecard_events(room_id, actor_seat, event_type, payload)
  values (p_room_id, v_seat, 'chat', jsonb_build_object('text', v_text))
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'actorSeat', v_seat, 'text', v_text);
end;
$$;

-- 채팅 지우기 — 방 상태(판 시작 · 판 끝 · 재대결)나 손님이 바뀌면 그 방 채팅을 지운다. 화면의 채팅 기록은 서버를 다시 읽지 않아 그대로다
--   보낸 지 10초가 안 된 말은 다음 정리 때 지운다 — 실시간 전달은 표에 그 줄이 아직 있는지 보고 상대에게 보내서, 닿기 전에 지우면 상대가 못 받을 수 있다
create or replace function public.onecard_clear_chat()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  delete from public.onecard_events
  where room_id = new.id and event_type = 'chat' and created_at < now() - interval '10 seconds';
  return null;
end;
$$;

drop trigger if exists onecard_clear_chat on public.onecard_rooms;
create trigger onecard_clear_chat
after update of status, guest_id on public.onecard_rooms
for each row when (old.status is distinct from new.status or old.guest_id is distinct from new.guest_id)
execute function public.onecard_clear_chat();

-- 휴면 막기(11-24) 그대로에 채팅 지우기를 더했다 — 하루 한 번(Vercel 예약 실행) 쓸 때, 판 중간에 창을 닫아 끝나지 않은 방에 남은 채팅까지 지운다
create or replace function public.onecard_keepalive()
returns timestamptz
language plpgsql security definer
set search_path = ''
as $$
declare
  v_at timestamptz;
begin
  insert into public.onecard_heartbeat as h (id, beat_at, beats) values (1, now(), 1)
  on conflict (id) do update set beat_at = now(), beats = h.beats + 1
  where h.beat_at < now() - interval '1 minute'
  returning h.beat_at into v_at;
  if v_at is null then
    select h.beat_at into v_at from public.onecard_heartbeat as h where h.id = 1;
  else
    delete from public.onecard_events where event_type = 'chat' and created_at < now() - interval '10 seconds';
  end if;
  return v_at;
end;
$$;

-- 3) 점수 — 2026-06-30 판 그대로에 상한만 99,999,999 로
create or replace function public.onecard_set_rating(p_room_id uuid, p_rating integer)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_room public.onecard_rooms%rowtype;
  v_seat smallint;
  v_rating integer := greatest(0, least(coalesce(p_rating, 0), 99999999));
begin
  select * into v_room from public.onecard_rooms where id = p_room_id for update;
  if not found or (v_room.host_id <> v_uid and v_room.guest_id is distinct from v_uid) then raise exception 'ROOM_NOT_FOUND'; end if;
  v_seat := case when v_room.host_id = v_uid then 0 else 1 end;
  update public.onecard_rooms
  set host_rating = case when v_seat = 0 then v_rating else host_rating end,
      guest_rating = case when v_seat = 1 then v_rating else guest_rating end,
      updated_at = now(), version = version + 1
  where id = p_room_id;
  return public.onecard_get_view(p_room_id);
end;
$$;

-- 앱에서 쓰는 새 함수만 로그인한 사람(authenticated)에게 연다. 캐릭터 비우기 · 채팅 지우기는 표가 바뀔 때만 돈다
-- 휴면 막기는 11-24 그대로 공개 키(anon)로 부른다(Vercel 예약 실행)
revoke execute on function public.onecard_clear_guest_avatar() from public, anon, authenticated;
revoke execute on function public.onecard_clear_chat() from public, anon, authenticated;
revoke execute on function public.onecard_keepalive() from public;
grant execute on function public.onecard_keepalive() to anon, authenticated;
revoke execute on function public.onecard_set_avatar(uuid, text) from public, anon;
revoke execute on function public.onecard_send_chat(uuid, text) from public, anon;
revoke execute on function public.onecard_get_view(uuid) from public, anon;
revoke execute on function public.onecard_set_rating(uuid, integer) from public, anon;
grant execute on function public.onecard_set_avatar(uuid, text) to authenticated;
grant execute on function public.onecard_send_chat(uuid, text) to authenticated;
grant execute on function public.onecard_get_view(uuid) to authenticated;
grant execute on function public.onecard_set_rating(uuid, integer) to authenticated;
