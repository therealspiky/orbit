\set ON_ERROR_STOP 1
do $$
declare b uuid; v uuid; pkg jsonb;
begin
 select t.v into b from t_ids t where k='brief2';
 select current_version_id into v from briefs where id=b;
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.export_brief_assets(%L,%L)',b,'88888888-8888-8888-8888-888888888888')),'asset export rejects stale version');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000e',format('select public.export_brief_assets(%L,%L)',b,v)),'commercial cannot export assets');
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000d',format('select public.export_brief_assets(%L,%L)',b,v)),'other tenant cannot export assets');
 perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000000b',true);
 execute 'set local role authenticated';
 pkg:=public.export_brief_assets(b,v);
 execute 'reset role';
 perform pg_temp.ok(pkg->>'version_id'=v::text and jsonb_typeof(pkg->'quote_cards')='array' and jsonb_typeof(pkg->'thumbnail_titles')='array','approved export binds assets to current version');
 perform pg_temp.ok(pkg->'approved_content'=(select content from brief_versions where id=v),'approved export returns exact saved copy');
 update sources set twi_beta=true where id=(select origin_source_id from briefs where id=b);
 perform pg_temp.ok(pg_temp.fails_as('00000000-0000-0000-0000-00000000000b',format('select public.export_brief_assets(%L,%L)',b,v)),'asset export preserves Twi language gate');
 update sources set twi_beta=false where id=(select origin_source_id from briefs where id=b);
end $$;
