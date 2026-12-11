-- ════════════════════════════════════════════════════════════════════════════
-- El despertador del robot de datos
-- ════════════════════════════════════════════════════════════════════════════
--
-- El robot (.github/workflows/datos.yml) lo lanzaba solo el programador de
-- GitHub, y ese programador no es de fiar: en diciembre de 2026 entraban de
-- una a cuatro de las pasadas del día, y del 10 al 11 de diciembre ninguna en
-- 24 horas. Lo dice su propia documentación: con carga, parte de lo
-- programado "puede descartarse". Sin pasadas no entran resultados, los picks
-- no se renuevan y la app se queda sin pick gratis.
--
-- Supabase sí tiene un reloj fiable: pg_cron. Desde aquí se le pide a GitHub
-- que lance el robot —la misma petición que el botón "Run workflow"— a las
-- mismas horas. El programador de GitHub se queda de respaldo, y si los dos
-- llegan a la misma franja el robot corre una sola vez (ver el trabajo
-- `decidir` del workflow).
--
-- ── Cómo se pone (una sola vez) ─────────────────────────────────────────────
--
--   1. En GitHub, un token que SOLO pueda lanzar este robot:
--      Settings → Developer settings → Personal access tokens →
--      Fine-grained tokens → Generate new token.
--        · Repository access: Only select repositories → picks
--        · Permissions → Repository permissions → Actions: Read and write
--        · Expiration: la más larga que deje. Apunta la fecha: cuando caduque,
--          el robot vuelve a depender solo de GitHub (ver "Cómo se comprueba").
--
--   2. En Supabase → Integrations → Vault → Add new secret:
--        · Name:  github_robot_datos
--        · Secret: el token del paso 1
--      Va al Vault (cifrado) y no aquí, para que el token no quede escrito en
--      este archivo, que es público, ni en el historial del editor SQL.
--
--   3. En Supabase → SQL Editor: pega este archivo entero y pulsa Run.
--      Se puede volver a ejecutar sin miedo: no duplica nada.
--
-- ── Cómo se comprueba ───────────────────────────────────────────────────────
--
--   Las tareas programadas:
--     select jobname, schedule, active from cron.job where jobname like 'robot-datos%';
--   Las últimas veces que sonó el despertador:
--     select start_time, status, return_message from cron.job_run_details
--      order by start_time desc limit 10;
--   Lo que contestó GitHub (se guarda unas horas):
--     select created, status_code, content from net._http_response
--      order by created desc limit 5;
--   204 es que GitHub aceptó. 401: token mal pegado o caducado. 404: el token
--   no tiene acceso al repositorio picks o le falta el permiso de Actions.
--
--   En GitHub, en la pestaña Actions, las pasadas que lanza Supabase se llaman
--   "Datos · Supabase · ligera" o "· completa".
--
-- ── Cómo se quita ───────────────────────────────────────────────────────────
--
--   select cron.unschedule('robot-datos-completa');
--   select cron.unschedule('robot-datos-ligera');

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- En un esquema propio y no en `public`: lo que está en public se puede llamar
-- desde la web con la clave anónima, y cualquiera podría lanzar el robot en
-- bucle. Este esquema no lo expone la API.
create schema if not exists robot;
revoke all on schema robot from public, anon, authenticated;

create or replace function robot.lanza(completa boolean)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  token text;
begin
  select decrypted_secret into token
    from vault.decrypted_secrets
   where name = 'github_robot_datos';

  if token is null then
    raise exception 'Falta el secreto github_robot_datos en el Vault de Supabase';
  end if;

  -- La petición no espera respuesta: pg_net la manda en segundo plano y deja
  -- lo que contestó GitHub en net._http_response.
  return net.http_post(
    url := 'https://api.github.com/repos/hansel512020-droid/picks/actions/workflows/datos.yml/dispatches',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || token,
      'Accept', 'application/vnd.github+json',
      'X-GitHub-Api-Version', '2022-11-28',
      'User-Agent', 'golden-picks-robot',
      'Content-Type', 'application/json'
    ),
    body := jsonb_build_object(
      'ref', 'master',
      'inputs', jsonb_build_object(
        'completa', case when completa then 'true' else 'false' end,
        'origen', 'supabase'
      )
    )
  );
end;
$$;

revoke all on function robot.lanza(boolean) from public, anon, authenticated;

-- Las mismas horas que el cron de datos.yml, en UTC como allí: la completa de
-- madrugada (20:37 en Ecuador) y las ligeras cada tres horas. Si se cambian
-- allí, se cambian aquí.
select cron.schedule('robot-datos-completa', '37 1 * * *', $$select robot.lanza(true)$$);
select cron.schedule('robot-datos-ligera', '37 4,7,10,13,16,19,22 * * *', $$select robot.lanza(false)$$);
