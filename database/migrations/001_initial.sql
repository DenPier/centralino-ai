CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'disabled')),
  default_pbx_connector_id uuid,
  default_fallback_destination_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pbx_connector_configurations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('3cx', 'generic_sip', 'asterisk', 'freepbx', 'public_did', 'proprietary_api')),
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'degraded')),
  sip_host text NOT NULL CHECK (length(sip_host) BETWEEN 1 AND 255),
  sip_port integer NOT NULL DEFAULT 5060 CHECK (sip_port BETWEEN 1 AND 65535),
  transport text NOT NULL DEFAULT 'udp' CHECK (transport IN ('udp', 'tcp', 'tls')),
  authentication_mode text NOT NULL DEFAULT 'ip' CHECK (authentication_mode IN ('ip', 'digest', 'mtls')),
  username text,
  encrypted_password text,
  caller_id_policy jsonb NOT NULL DEFAULT '{"from":"original","pai":true,"rpid":false}'::jsonb,
  dial_prefix text NOT NULL DEFAULT '',
  strip_prefix text NOT NULL DEFAULT '',
  timeout_seconds integer NOT NULL DEFAULT 25 CHECK (timeout_seconds BETWEEN 1 AND 300),
  codec_preferences text[] NOT NULL DEFAULT ARRAY['PCMA','PCMU']::text[],
  tls_enabled boolean NOT NULL DEFAULT false,
  srtp_enabled boolean NOT NULL DEFAULT false,
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE departments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL,
  aliases text[] NOT NULL DEFAULT '{}',
  fallback_destination_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE destinations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('extension', 'queue', 'ring_group', 'voicemail', 'public_number', 'sip_uri', 'operator', 'external_api')),
  label text NOT NULL,
  pbx_connector_id uuid NOT NULL,
  internal_extension text,
  dial_string text NOT NULL CHECK (length(dial_string) BETWEEN 1 AND 128),
  timeout_seconds integer NOT NULL DEFAULT 20 CHECK (timeout_seconds BETWEEN 1 AND 300),
  fallback_destination_id uuid,
  active boolean NOT NULL DEFAULT true,
  failure_policy jsonb NOT NULL DEFAULT '{"busy":"fallback","no_answer":"fallback","rejected":"fallback","unavailable":"fallback"}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, label),
  CONSTRAINT destination_connector_same_tenant
    FOREIGN KEY (pbx_connector_id, tenant_id)
    REFERENCES pbx_connector_configurations(id, tenant_id)
);

ALTER TABLE destinations ADD CONSTRAINT destination_fallback_same_tenant
  FOREIGN KEY (fallback_destination_id, tenant_id)
  REFERENCES destinations(id, tenant_id)
  DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE departments ADD CONSTRAINT department_fallback_same_tenant
  FOREIGN KEY (fallback_destination_id, tenant_id)
  REFERENCES destinations(id, tenant_id)
  DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE tenants ADD CONSTRAINT tenant_default_connector
  FOREIGN KEY (default_pbx_connector_id, id)
  REFERENCES pbx_connector_configurations(id, tenant_id)
  DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE tenants ADD CONSTRAINT tenant_default_fallback
  FOREIGN KEY (default_fallback_destination_id, id)
  REFERENCES destinations(id, tenant_id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE employees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  first_name text NOT NULL,
  last_name text NOT NULL,
  display_name text NOT NULL,
  email text,
  role text,
  department_id uuid,
  active boolean NOT NULL DEFAULT true,
  aliases text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  CONSTRAINT employee_department_same_tenant
    FOREIGN KEY (department_id, tenant_id)
    REFERENCES departments(id, tenant_id),
  UNIQUE (tenant_id, email)
);

CREATE TABLE employee_destinations (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL,
  destination_id uuid NOT NULL,
  priority integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, employee_id, destination_id),
  FOREIGN KEY (employee_id, tenant_id) REFERENCES employees(id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (destination_id, tenant_id) REFERENCES destinations(id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE called_number_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  called_number text NOT NULL,
  source_trunk text NOT NULL DEFAULT '*',
  sip_domain text,
  active boolean NOT NULL DEFAULT true,
  UNIQUE (called_number, source_trunk)
);

CREATE TABLE call_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_call_id text NOT NULL CHECK (length(external_call_id) BETWEEN 1 AND 255),
  sip_call_id text,
  correlation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  caller_id text NOT NULL,
  called_number text NOT NULL,
  source_trunk text,
  status text NOT NULL DEFAULT 'RECEIVED' CHECK (status IN (
    'RECEIVED','AI_DIALING','AI_RINGING','AI_CONNECTED','DESTINATION_RESOLVING',
    'DESTINATION_RESOLVED','TRANSFER_REQUESTED','PBX_DIALING','PBX_RINGING',
    'PBX_ANSWERED','BRIDGING','BRIDGED','FALLBACK_DIALING','COMPLETED','FAILED','CANCELLED'
  )),
  elevenlabs_conversation_id text,
  selected_destination_id uuid,
  route_token_fingerprint text,
  started_at timestamptz NOT NULL DEFAULT now(),
  transferred_at timestamptz,
  answered_at timestamptz,
  ended_at timestamptz,
  failure_code text,
  failure_reason text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, external_call_id),
  UNIQUE (correlation_id),
  FOREIGN KEY (selected_destination_id, tenant_id) REFERENCES destinations(id, tenant_id)
);

CREATE TABLE call_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_session_id uuid NOT NULL REFERENCES call_sessions(id) ON DELETE CASCADE,
  idempotency_key text,
  event_type text NOT NULL CHECK (event_type IN (
    'incoming','ai_dialing','ai_ringing','ai_connected','resolving','resolved',
    'transfer_requested','pbx_dialing','pbx_ringing','answered','bridging','bridged',
    'fallback_dialing','busy','no_answer','rejected','failed','caller_hangup',
    'destination_hangup','completed'
  )),
  source text NOT NULL CHECK (source IN ('carrier','freeswitch','api','worker','elevenlabs','pbx')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (call_session_id, idempotency_key)
);

CREATE INDEX employees_tenant_active_idx ON employees (tenant_id, active);
CREATE INDEX employees_display_trgm_idx ON employees USING gin (display_name gin_trgm_ops);
CREATE INDEX departments_tenant_idx ON departments (tenant_id);
CREATE INDEX destinations_tenant_active_idx ON destinations (tenant_id, active);
CREATE INDEX call_sessions_tenant_status_idx ON call_sessions (tenant_id, status);
CREATE INDEX call_sessions_sip_call_idx ON call_sessions (sip_call_id);
CREATE INDEX call_events_session_time_idx ON call_events (call_session_id, occurred_at);
CREATE INDEX called_number_lookup_idx ON called_number_mappings (called_number, source_trunk) WHERE active;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER tenants_updated_at BEFORE UPDATE ON tenants FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER connectors_updated_at BEFORE UPDATE ON pbx_connector_configurations FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER departments_updated_at BEFORE UPDATE ON departments FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER destinations_updated_at BEFORE UPDATE ON destinations FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER employees_updated_at BEFORE UPDATE ON employees FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER call_sessions_updated_at BEFORE UPDATE ON call_sessions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON COLUMN pbx_connector_configurations.encrypted_password IS
  'Envelope-encrypted secret only. Never expose it from an API response.';
COMMENT ON COLUMN call_sessions.route_token_fingerprint IS
  'Short non-secret fingerprint for correlation; the token and its SHA-256 key live in Redis.';
