\set ON_ERROR_STOP 1
do $$
declare ep uuid; pe uuid; grp uuid; n int;
begin
 select v into ep from t_ids where k='ep';select v into pe from t_ids where k='guest';select v into grp from t_ids where k='org';
 insert into episode_credits(org_id,episode_id,person_id,credit_role) values(grp,ep,pe,'producer');
 perform pg_temp.ok((select count(*)=1 and sum(attributed_value)=1000 from approved_person_metrics where episode_id=ep and metric_type='reach' and person_id=pe),'same person with two roles is credited once');
 perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000a',true);
 execute 'set local role authenticated';
 n:=public.compute_airtime(ep);
 execute 'reset role';
 perform pg_temp.ok(n=0,'identical airtime recomputation is idempotent');
end $$;
