-- 0135: 로그인 절차 기록을 정리해도 쓰고 있는 세션은 살아 있다 (v1.70, 2026-12-29 무한 새로고침).
--
-- 끝난 로그인 절차는 35일 뒤 지우고, 그때 0093 트리거가 세션 번호를 폐기 표시(oauth_auth_session_id_tombstones)에 남긴다.
-- 표시의 목적은 지운 기록의 세션 번호가 다시 만들어지는 것을 막는 것이다. 그런데 판정 함수가 표시만 있으면 거부해서,
-- 로그인하고 35~65일이 지난 회원의 살아 있는 세션까지 서버가 거부했다(운영 실측: 회원 44개, 익명 30개).
-- 표시보다 먼저 만들어진 세션은 원래 세션이므로 살아 있는 것으로 본다. 표시 뒤에 만들어진 세션은 종전대로 거부한다.
create or replace function public.oauth_current_auth_session_live()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_session_id_text text := auth.jwt()->>'session_id';
  v_session_id uuid;
begin
  if v_user_id is null
     or v_session_id_text is null
     or v_session_id_text !~
       '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    return false;
  end if;
  begin
    v_session_id := v_session_id_text::uuid;
  exception
    when invalid_text_representation then
      return false;
  end;
  return exists (
    select 1
      from auth.sessions as auth_session
     where auth_session.id = v_session_id
       and auth_session.user_id = v_user_id
       and not exists (
         select 1
           from public.oauth_auth_session_id_tombstones as tombstone
          where tombstone.session_id = auth_session.id
            and tombstone.tombstoned_at <= coalesce(auth_session.created_at, 'infinity'::timestamptz)
       )
  );
end;
$$;

comment on function public.oauth_current_auth_session_live() is
  '현재 JWT 의 세션이 auth.sessions 에 살아 있는지 — 폐기 표시 뒤에 같은 번호로 다시 만들어진 세션은 거부한다(0135).';
