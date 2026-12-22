// The SQL of a recorder's move to another org (recorder-transfer.js). Run as nvr_system in one transaction.
// The composite foreign keys (org_id, recorder_id) are not deferrable, so the recorder and the rows that
// point at it change org in ONE statement (MOVE): a NO ACTION key is checked at the end of the statement.

/** The recorder as the move reads it: $1 its uuid or public id. */
export const FIND_RECORDER = `select id, public_id, org_id, site_id, secret_ciphertext from app.recorders
  where public_id = $1 or id::text = $1`;
/** Locks it for the move and reads what must not have changed since the secrets were re-encrypted. */
export const LOCK_RECORDER = 'select org_id, site_id, secret_ciphertext from app.recorders where id = $1 for update';
/** The encrypted settings rows of the recorder: $1 its uuid. */
export const SETTINGS_ROWS = Object.freeze({
  changes: 'select id, record_ciphertext as blob from app.settings_changes where recorder_id = $1 order by id',
  snapshots: 'select id, document_ciphertext as blob from app.settings_snapshots where recorder_id = $1 order by id',
});
export const LOCK_SETTINGS = Object.freeze({
  changes: `${SETTINGS_ROWS.changes} for update`,
  snapshots: `${SETTINGS_ROWS.snapshots} for update`,
});
export const TARGET_ORG = 'select id, parent_org_id, status from app.orgs where id = $1';
/** The target org as the move decided on it, held for the move: $1 its id. */
export const LOCK_TARGET_ORG = 'select parent_org_id, status from app.orgs where id = $1 for share';
export const TARGET_SITE = 'select id from app.sites where org_id = $1 and id = $2';

/** Guest links of the old org to the recorder's cameras, clips and packs: $1 old org, $2 uuid, $3 public id. */
export const DELETE_LINKS = `delete from app.share_links l where l.org_id = $1 and (
    l.camera_id in (select id from app.cameras where recorder_id = $2)
    or l.clip_id in (select id from app.clips where org_id = $1 and recorder_id = $2)
    or l.evidence_id in (select id from app.evidence_packs where org_id = $1 and recorder_public_id = $3))
  returning l.id`;
/** Grants of the old org on the recorder or one of its cameras: $1 old org, $2 uuid. */
export const DELETE_GRANTS = `delete from app.grants g where g.org_id = $1 and (g.recorder_id = $2
    or g.camera_id in (select id from app.cameras where recorder_id = $2))
  returning g.id`;
/** Stored bytes that move (kept clips and packs): $1 old org, $2 uuid, $3 public id. */
export const STORED_BYTES = `select
    coalesce((select sum(bytes) from app.clips where org_id = $1 and recorder_id = $2 and deleted_at is null), 0)
  + coalesce((select sum(bytes) from app.evidence_packs where org_id = $1 and recorder_public_id = $3
      and deleted_at is null), 0) as bytes`;

/** $1 uuid, $2 public id, $3 old org, $4 new org, $5 new site, $6 secret, $7 its key version. */
export const MOVE = `with
  rec as (update app.recorders set org_id = $4, site_id = $5, secret_ciphertext = $6, secret_key_version = $7
    where id = $1 and org_id = $3 returning id),
  cam as (update app.cameras set org_id = $4 where recorder_id = $1 returning id),
  bm as (update app.bookmarks set org_id = $4 where recorder_id = $1 returning id),
  cl as (update app.clips set org_id = $4 where recorder_id = $1 returning id),
  ev as (update app.evidence_packs set org_id = $4 where org_id = $3 and recorder_public_id = $2 returning id),
  sc as (update app.settings_changes set org_id = $4 where recorder_id = $1 returning id),
  ss as (update app.settings_snapshots set org_id = $4 where recorder_id = $1 returning id)
  select (select count(*) from rec) as recorders, (select count(*) from cam) as cameras,
    (select count(*) from bm) as bookmarks, (select count(*) from cl) as clips, (select count(*) from ev) as evidence,
    (select count(*) from sc) as settings_changes, (select count(*) from ss) as settings_snapshots`;

/** A settings row's ciphertext under the new org's key: $1 uuid, $2 row id, $3 the new blob. */
export const RESEAL = Object.freeze({
  changes: 'update app.settings_changes set record_ciphertext = $3 where recorder_id = $1 and id = $2',
  snapshots: 'update app.settings_snapshots set document_ciphertext = $3 where recorder_id = $1 and id = $2',
});

/** The old org's views (shared and personal) lose their tiles of the recorder: $1 old org, $2 public id. */
export const CLEAR_TILES = `update app.views v set tiles = (
    select jsonb_agg(case when e.t ->> 'nvrId' = $2 then 'null'::jsonb else e.t end order by e.n)
    from jsonb_array_elements(v.tiles) with ordinality as e(t, n)), updated_at = now()
  where v.org_id = $1 and v.tiles @> jsonb_build_array(jsonb_build_object('nvrId', $2::text))
  returning v.id`;
/** The old org's tours lose their steps of the recorder; one left with none is removed (a tour needs one). */
export const CLEAR_STEPS = `update app.tours r set steps = coalesce((
    select jsonb_agg(e.s order by e.n) from jsonb_array_elements(r.steps) with ordinality as e(s, n)
    where not (e.s ->> 'kind' = 'recorder' and e.s ->> 'id' = $2)), '[]'::jsonb), updated_at = now()
  where r.org_id = $1 and r.steps @> jsonb_build_array(jsonb_build_object('kind', 'recorder', 'id', $2::text))
  returning r.id`;
export const DROP_EMPTY_TOURS = "delete from app.tours where org_id = $1 and steps = '[]'::jsonb and id = any ($2::uuid[]) returning id";
/** A changed list moves to its next version, so pages holding the old one are answered STALE. */
export const BUMP_LIST = `insert into app.org_list_versions as v (org_id, list, version) values ($1, $2, 2)
  on conflict (org_id, list) do update set version = v.version + 1`;
