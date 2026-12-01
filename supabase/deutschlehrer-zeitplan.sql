-- Install after deploying the function and configuring both named Vault secrets.
-- Every ten minutes from 21:00 to 22:50 German time, each call queues the new Claude messages
-- and works through them for up to 90 seconds. The UTC hours cover Berlin's daylight-saving changes.
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('hallosaurus-deutschlehrer', '*/10 19,20,21 * * *', $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name='project_url') || '/functions/v1/deutschlehrer',
    headers := jsonb_build_object('Content-Type','application/json','X-Hallosaurus-Job',
      (select decrypted_secret from vault.decrypted_secrets where name='hallosaurus_job_secret')),
    body := '{}'::jsonb, timeout_milliseconds := 150000)
  where extract(hour from now() at time zone 'Europe/Berlin') in (21,22)
$job$);
