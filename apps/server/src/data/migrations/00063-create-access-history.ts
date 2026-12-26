import { sql, type Migration } from 'kysely';

// Each entry: the table, when its trigger fires, and the function body.
// `before` and `after` describe the access itself; NULL means none. A change
// that leaves the access as it was is not recorded.
const recorders: { table: string; events: string[]; body: string }[] = [
  {
    table: 'users',
    events: [
      'AFTER INSERT OR DELETE ON users FOR EACH ROW',
      'AFTER UPDATE OF role, status ON users FOR EACH ROW',
    ],
    body: `
      IF TG_OP <> 'INSERT' AND OLD.status = 1 AND OLD.role <> 'none' THEN
        v_before := jsonb_build_object('role', OLD.role);
      END IF;
      IF TG_OP <> 'DELETE' AND NEW.status = 1 AND NEW.role <> 'none' THEN
        v_after := jsonb_build_object('role', NEW.role);
      END IF;
      IF TG_OP = 'DELETE' THEN NEW := OLD; END IF;
      PERFORM access_history_add('workspace_role', NEW.workspace_id,
        'user', NEW.id, NEW.account_id, 'workspace', NEW.workspace_id,
        v_before, v_after);`,
  },
  {
    table: 'accounts',
    events: [
      'AFTER INSERT OR DELETE ON accounts FOR EACH ROW',
      'AFTER UPDATE OF status ON accounts FOR EACH ROW',
    ],
    body: `
      IF TG_OP <> 'INSERT' THEN
        v_before := access_history_account(OLD.status);
      END IF;
      IF TG_OP <> 'DELETE' THEN
        v_after := access_history_account(NEW.status);
      ELSE
        NEW := OLD;
      END IF;
      PERFORM access_history_add('account_status', NULL,
        'account', NEW.id, NEW.id, 'server', NULL, v_before, v_after);`,
  },
  {
    // The space or chat itself is authoritative. The collaborations table is
    // derived from it and from the groups, and would repeat both.
    table: 'nodes',
    events: [
      `AFTER INSERT ON nodes FOR EACH ROW
        WHEN (NEW.type IN ('space', 'chat'))`,
      `AFTER DELETE ON nodes FOR EACH ROW
        WHEN (OLD.type IN ('space', 'chat'))`,
      `AFTER UPDATE OF attributes ON nodes FOR EACH ROW
        WHEN (NEW.type IN ('space', 'chat') AND
          OLD.attributes->'collaborators' IS DISTINCT FROM
          NEW.attributes->'collaborators')`,
    ],
    body: `
      IF TG_OP <> 'INSERT' THEN
        v_before := OLD.attributes->'collaborators';
      END IF;
      IF TG_OP <> 'DELETE' THEN
        v_after := NEW.attributes->'collaborators';
      ELSE
        NEW := OLD;
      END IF;
      FOR v_key IN
        SELECT jsonb_object_keys(access_history_object(v_before))
        UNION
        SELECT jsonb_object_keys(access_history_object(v_after))
      LOOP
        PERFORM access_history_add('space_access', NEW.workspace_id,
          'user', v_key, NULL, NEW.type, NEW.id,
          CASE WHEN v_before->>v_key IS NOT NULL
            THEN jsonb_build_object('role', v_before->>v_key) END,
          CASE WHEN v_after->>v_key IS NOT NULL
            THEN jsonb_build_object('role', v_after->>v_key) END);
      END LOOP;`,
  },
  {
    // What a page inherits depends on where it is.
    table: 'nodes_location',
    events: [
      `AFTER UPDATE OF attributes, root_id ON nodes FOR EACH ROW
        WHEN (NEW.type IN ('page', 'folder', 'database') AND
          (OLD.parent_id IS DISTINCT FROM NEW.parent_id OR
           OLD.root_id IS DISTINCT FROM NEW.root_id))`,
    ],
    body: `
      PERFORM access_history_add('location', NEW.workspace_id,
        NULL, NULL, NULL, NEW.type, NEW.id,
        jsonb_build_object('parentId', OLD.parent_id, 'spaceId', OLD.root_id),
        jsonb_build_object('parentId', NEW.parent_id, 'spaceId', NEW.root_id));`,
  },
  {
    table: 'page_shares',
    events: ['AFTER INSERT OR UPDATE OR DELETE ON page_shares FOR EACH ROW'],
    body: `
      IF TG_OP <> 'INSERT' THEN
        v_before := jsonb_build_object('role', OLD.role,
          'includesFolders', OLD.include_folder_descendants);
      END IF;
      IF TG_OP <> 'DELETE' THEN
        v_after := jsonb_build_object('role', NEW.role,
          'includesFolders', NEW.include_folder_descendants);
      ELSE
        NEW := OLD;
      END IF;
      -- A share also ends when its page or its person is deleted. Only the
      -- other one still tells which workspace this was.
      v_workspace := coalesce(
        (SELECT workspace_id FROM nodes WHERE id = NEW.page_id),
        (SELECT workspace_id FROM users WHERE id = NEW.viewer_id));
      PERFORM access_history_add('page_share', v_workspace,
        'user', NEW.viewer_id, NULL, 'page', NEW.page_id, v_before, v_after);`,
  },
  {
    table: 'workspace_groups',
    events: [
      'AFTER INSERT OR DELETE ON workspace_groups FOR EACH ROW',
      'AFTER UPDATE OF name ON workspace_groups FOR EACH ROW',
    ],
    body: `
      IF TG_OP <> 'INSERT' THEN
        v_before := jsonb_build_object('name', OLD.name);
      END IF;
      IF TG_OP <> 'DELETE' THEN
        v_after := jsonb_build_object('name', NEW.name);
      ELSE
        NEW := OLD;
      END IF;
      PERFORM access_history_add('group', NEW.workspace_id,
        'group', NEW.id, NULL, 'workspace', NEW.workspace_id,
        v_before, v_after);`,
  },
  {
    table: 'workspace_group_members',
    events: ['AFTER INSERT OR DELETE ON workspace_group_members FOR EACH ROW'],
    body: `
      IF TG_OP = 'DELETE' THEN
        v_before := jsonb_build_object('role', 'member');
        NEW := OLD;
      ELSE
        v_after := jsonb_build_object('role', 'member');
      END IF;
      PERFORM access_history_add('group_member', NEW.workspace_id,
        'user', NEW.user_id, NULL, 'group', NEW.group_id, v_before, v_after);`,
  },
  {
    table: 'workspace_group_grants',
    events: [
      'AFTER INSERT OR UPDATE OR DELETE ON workspace_group_grants FOR EACH ROW',
    ],
    body: `
      IF TG_OP <> 'INSERT' THEN
        v_before := jsonb_build_object('role', OLD.role,
          'includesFolders', OLD.include_folder_descendants);
      END IF;
      IF TG_OP <> 'DELETE' THEN
        v_after := jsonb_build_object('role', NEW.role,
          'includesFolders', NEW.include_folder_descendants);
      ELSE
        NEW := OLD;
      END IF;
      PERFORM access_history_add('group_access', NEW.workspace_id,
        'group', NEW.group_id, NULL,
        CASE right(NEW.target_id, 2) WHEN 'sp' THEN 'space' ELSE 'page' END,
        NEW.target_id, v_before, v_after);`,
  },
  ...(['page', 'space'] as const).map((target) => ({
    // Never the token or its digest.
    table: `${target}_invitations`,
    events: [
      `AFTER INSERT OR UPDATE OR DELETE ON ${target}_invitations FOR EACH ROW`,
    ],
    body: `
      IF TG_OP <> 'INSERT' THEN
        v_before := jsonb_build_object('role', OLD.role,
          'expiresAt', access_history_time(OLD.expires_at));
      END IF;
      IF TG_OP <> 'DELETE' THEN
        v_after := jsonb_build_object('role', NEW.role,
          'expiresAt', access_history_time(NEW.expires_at));
      ELSE
        NEW := OLD;
      END IF;
      v_workspace := coalesce(
        (SELECT workspace_id FROM nodes WHERE id = NEW.${target}_id),
        (SELECT workspace_id FROM users WHERE id = NEW.inviter_id));
      PERFORM access_history_add('${target}_invitation', v_workspace,
        'email', NEW.email, NULL, '${target}', NEW.${target}_id,
        v_before, v_after);`,
  })),
  {
    // A key can reach several workspaces. Each workspace gets its own entry,
    // so its administrators do not learn about the others. The columns leave
    // out last_used_at, which every request of the key writes.
    table: 'agent_keys',
    events: [
      'AFTER INSERT OR DELETE ON agent_keys FOR EACH ROW',
      `AFTER UPDATE OF name, scopes, created_workspace_scopes,
        allow_workspace_creation, allow_space_creation, claimed_at, expires_at,
        revoked_at, primary_scope_revoked_at ON agent_keys FOR EACH ROW`,
    ],
    body: `
      IF TG_OP <> 'INSERT' THEN v_before := access_history_agent_key(OLD); END IF;
      IF TG_OP <> 'DELETE' THEN
        v_after := access_history_agent_key(NEW);
      ELSE
        NEW := OLD;
      END IF;
      FOR v_key IN
        SELECT jsonb_object_keys(access_history_object(v_before))
        UNION
        SELECT jsonb_object_keys(access_history_object(v_after))
      LOOP
        PERFORM access_history_add('agent_key', nullif(v_key, 'server'),
          'agent_key', NEW.id::text, NEW.account_id,
          CASE v_key WHEN 'server' THEN 'server' ELSE 'workspace' END,
          nullif(v_key, 'server'), v_before->v_key, v_after->v_key);
      END LOOP;`,
  },
  {
    table: 'agent_management_keys',
    events: [
      'AFTER INSERT OR DELETE ON agent_management_keys FOR EACH ROW',
      `AFTER UPDATE OF name, expires_at, revoked_at
        ON agent_management_keys FOR EACH ROW`,
    ],
    body: `
      IF TG_OP <> 'INSERT' AND OLD.revoked_at IS NULL THEN
        v_before := jsonb_build_object('name', OLD.name, 'purpose', OLD.purpose,
          'expiresAt', access_history_time(OLD.expires_at));
      END IF;
      IF TG_OP = 'DELETE' THEN
        NEW := OLD;
      ELSIF NEW.revoked_at IS NULL THEN
        v_after := jsonb_build_object('name', NEW.name, 'purpose', NEW.purpose,
          'expiresAt', access_history_time(NEW.expires_at));
      END IF;
      PERFORM access_history_add('management_key', NEW.workspace_id,
        'management_key', NEW.id::text, NEW.account_id,
        CASE WHEN NEW.workspace_id IS NULL THEN 'server' ELSE 'workspace' END,
        NEW.workspace_id, v_before, v_after);`,
  },
  {
    table: 'agent_membership_delegations',
    events: [
      `AFTER INSERT OR UPDATE OR DELETE
        ON agent_membership_delegations FOR EACH ROW`,
    ],
    body: `
      IF TG_OP <> 'INSERT' AND OLD.enabled THEN
        v_before := jsonb_build_object('spaceIds', to_jsonb(OLD.managed_space_ids));
      END IF;
      IF TG_OP = 'DELETE' THEN
        NEW := OLD;
      ELSIF NEW.enabled THEN
        v_after := jsonb_build_object('spaceIds', to_jsonb(NEW.managed_space_ids));
      END IF;
      PERFORM access_history_add('membership_delegation', NEW.workspace_id,
        'account', NEW.account_id, NEW.account_id,
        'workspace', NEW.workspace_id, v_before, v_after);`,
  },
  {
    table: 'workspaces',
    events: [
      'AFTER INSERT OR DELETE ON workspaces FOR EACH ROW',
      `AFTER UPDATE OF status, agent_access_enabled, space_creation_admins_only
        ON workspaces FOR EACH ROW`,
    ],
    body: `
      IF TG_OP <> 'INSERT' THEN
        v_before := jsonb_build_object('active', OLD.status = 1,
          'agentAccess', OLD.agent_access_enabled,
          'spaceCreationAdminsOnly', OLD.space_creation_admins_only);
      END IF;
      IF TG_OP <> 'DELETE' THEN
        v_after := jsonb_build_object('active', NEW.status = 1,
          'agentAccess', NEW.agent_access_enabled,
          'spaceCreationAdminsOnly', NEW.space_creation_admins_only);
      ELSE
        NEW := OLD;
      END IF;
      PERFORM access_history_add('workspace_policy', NEW.id,
        NULL, NULL, NULL, 'workspace', NEW.id, v_before, v_after);`,
  },
  {
    table: 'workspace_creation_audit',
    events: ['AFTER INSERT ON workspace_creation_audit FOR EACH ROW'],
    body: `
      SELECT CASE WHEN allowed THEN '{"allowed": true}'::jsonb END INTO v_before
        FROM workspace_creation_audit
        WHERE target_account_id = NEW.target_account_id
          AND sequence < NEW.sequence
        ORDER BY sequence DESC LIMIT 1;
      IF NEW.allowed THEN v_after := '{"allowed": true}'::jsonb; END IF;
      PERFORM access_history_add('workspace_creation', NULL,
        'account', NEW.target_account_id, NEW.target_account_id,
        'server', NULL, v_before, v_after);`,
  },
  {
    table: 'account_verification_settings_audit',
    events: [
      'AFTER INSERT ON account_verification_settings_audit FOR EACH ROW',
    ],
    body: `
      PERFORM access_history_add('verification_mode', NULL,
        NULL, NULL, NULL, 'server', NULL,
        jsonb_build_object('mode', NEW.previous_mode),
        jsonb_build_object('mode', NEW.new_mode));`,
  },
];

// The nodes table has two recorders, so a recorder's name is not always the
// name of its table.
const functionName = (table: string) => `record_access_${table}`;
const triggerName = (table: string, index: number) =>
  `trg_record_access_${table}_${index}`;

const helpers = [
  `CREATE FUNCTION access_history_object(value jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE AS $$
      SELECT CASE WHEN jsonb_typeof(value) = 'object' THEN value ELSE '{}' END
    $$`,
  `CREATE FUNCTION access_history_time(value timestamptz) RETURNS text
    LANGUAGE sql STABLE AS $$
      SELECT to_char(value AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    $$`,
  `CREATE FUNCTION access_history_account(status integer) RETURNS jsonb
    LANGUAGE sql IMMUTABLE AS $$
      SELECT jsonb_build_object('status', CASE status
        WHEN 0 THEN 'invited' WHEN 1 THEN 'active' WHEN 2 THEN 'unverified'
        WHEN 3 THEN 'suspended' ELSE status::text END)
    $$`,
  // The access of a key by workspace, and under 'server' what is not tied to
  // one. NULL when the key is revoked.
  `CREATE FUNCTION access_history_agent_key(k agent_keys) RETURNS jsonb
    LANGUAGE plpgsql STABLE SET search_path FROM CURRENT AS $$
    DECLARE
      v_common jsonb := jsonb_build_object('name', k.name,
        'expiresAt', access_history_time(k.expires_at),
        'claimed', k.claimed_at IS NOT NULL,
        'allowSpaceCreation', k.allow_space_creation);
      v_result jsonb := '{}';
      v_workspace text;
    BEGIN
      IF k.revoked_at IS NOT NULL THEN RETURN NULL; END IF;
      IF k.primary_scope_revoked_at IS NULL THEN
        v_result := jsonb_build_object(k.workspace_id,
          v_common || jsonb_build_object('scopes', k.scopes));
      END IF;
      FOR v_workspace IN
        SELECT jsonb_object_keys(access_history_object(k.created_workspace_scopes))
      LOOP
        v_result := v_result || jsonb_build_object(v_workspace, v_common ||
          jsonb_build_object('scopes', k.created_workspace_scopes->v_workspace));
      END LOOP;
      IF k.allow_workspace_creation THEN
        v_result := v_result || jsonb_build_object('server',
          jsonb_build_object('name', k.name, 'allowWorkspaceCreation', true,
            'expiresAt', access_history_time(k.expires_at)));
      END IF;
      RETURN v_result;
    END; $$`,
  // The server names the actor for the length of its transaction. A change
  // without one is still recorded, as made by someone unknown.
  `CREATE FUNCTION access_history_add(
      p_kind text, p_workspace text,
      p_subject_type text, p_subject text, p_subject_account text,
      p_target_type text, p_target text, p_before jsonb, p_after jsonb
    ) RETURNS void LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
    DECLARE
      v_actor jsonb :=
        nullif(current_setting('tsuzunowa.actor', true), '')::jsonb;
    BEGIN
      IF p_before IS NOT DISTINCT FROM p_after THEN RETURN; END IF;
      INSERT INTO access_history (
        workspace_id, actor_type, actor_account_id, actor_key_id, actor_source,
        kind, action, subject_type, subject_id, subject_account_id,
        target_type, target_id, before, after
      ) VALUES (
        p_workspace, coalesce(v_actor->>'type', 'unknown'),
        coalesce(v_actor->>'accountId',
          (SELECT account_id FROM users WHERE id = v_actor->>'userId')),
        v_actor->>'keyId', v_actor->>'source',
        p_kind,
        CASE WHEN p_before IS NULL THEN 'added'
          WHEN p_after IS NULL THEN 'removed' ELSE 'changed' END,
        p_subject_type, p_subject,
        coalesce(p_subject_account, CASE WHEN p_subject_type = 'user'
          THEN (SELECT account_id FROM users WHERE id = p_subject) END),
        p_target_type, p_target, p_before, p_after
      );
    END; $$`,
  // Entries are only ever added. Old ones may be deleted, recent ones never.
  `CREATE FUNCTION protect_access_history() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'DELETE' AND
        OLD.occurred_at < now() - interval '720 hours' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'access_history cannot be changed';
    END; $$`,
  `CREATE TRIGGER trg_protect_access_history
    BEFORE UPDATE OR DELETE ON access_history
    FOR EACH ROW EXECUTE FUNCTION protect_access_history()`,
  `CREATE TRIGGER trg_protect_access_history_truncate
    BEFORE TRUNCATE ON access_history
    FOR EACH STATEMENT EXECUTE FUNCTION protect_access_history()`,
];

const helperFunctions = [
  'protect_access_history()',
  'access_history_add(text,text,text,text,text,text,text,jsonb,jsonb)',
  'access_history_agent_key(agent_keys)',
  'access_history_account(integer)',
  'access_history_time(timestamptz)',
  'access_history_object(jsonb)',
];

export const createAccessHistory: Migration = {
  async up(db) {
    // No foreign keys: the record outlives the people and pages it is about.
    await db.schema
      .createTable('access_history')
      .addColumn('sequence', 'bigserial', (c) => c.primaryKey())
      .addColumn('occurred_at', 'timestamptz', (c) =>
        c.notNull().defaultTo(sql`clock_timestamp()`)
      )
      .addColumn('workspace_id', 'varchar(30)')
      .addColumn('actor_type', 'varchar(20)', (c) => c.notNull())
      .addColumn('actor_account_id', 'varchar(30)')
      .addColumn('actor_key_id', 'varchar(36)')
      .addColumn('actor_source', 'text')
      .addColumn('kind', 'varchar(30)', (c) => c.notNull())
      .addColumn('action', 'varchar(10)', (c) => c.notNull())
      .addColumn('subject_type', 'varchar(20)')
      .addColumn('subject_id', 'text')
      .addColumn('subject_account_id', 'varchar(30)')
      .addColumn('target_type', 'varchar(20)', (c) => c.notNull())
      .addColumn('target_id', 'text')
      .addColumn('before', 'jsonb')
      .addColumn('after', 'jsonb')
      .execute();
    await db.schema
      .createIndex('access_history_workspace_idx')
      .on('access_history')
      .columns(['workspace_id', 'sequence'])
      .execute();
    await db.schema
      .createIndex('access_history_time_idx')
      .on('access_history')
      .column('occurred_at')
      .execute();
    // When recording began, and the server operators last seen in the
    // configuration.
    await db.schema
      .createTable('access_history_state')
      .addColumn('key', 'varchar(30)', (c) => c.primaryKey())
      .addColumn('value', 'jsonb', (c) => c.notNull())
      .execute();
    await sql`INSERT INTO access_history_state (key, value)
      VALUES ('started', to_jsonb(now()))`.execute(db);

    for (const helper of helpers) await sql.raw(helper).execute(db);
    for (const { table, events, body } of recorders) {
      const name = functionName(table);
      await sql
        .raw(
          `CREATE FUNCTION ${name}() RETURNS trigger
            LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
          DECLARE
            v_before jsonb;
            v_after jsonb;
            v_workspace text;
            v_key text;
          BEGIN
            ${body}
            RETURN NULL;
          END; $$`
        )
        .execute(db);
      for (const [index, event] of events.entries())
        await sql
          .raw(
            `CREATE TRIGGER ${triggerName(table, index)} ${event}
              EXECUTE FUNCTION ${name}()`
          )
          .execute(db);
    }
  },
  async down(db) {
    for (const { table, events } of recorders) {
      const target = table === 'nodes_location' ? 'nodes' : table;
      for (const index of events.keys())
        await sql
          .raw(`DROP TRIGGER ${triggerName(table, index)} ON ${target}`)
          .execute(db);
      await sql.raw(`DROP FUNCTION ${functionName(table)}()`).execute(db);
    }
    await db.schema.dropTable('access_history_state').execute();
    await db.schema.dropTable('access_history').execute();
    for (const name of helperFunctions)
      await sql.raw(`DROP FUNCTION ${name}`).execute(db);
  },
};
