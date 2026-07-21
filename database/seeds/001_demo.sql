BEGIN;

INSERT INTO tenants (id, name, slug, status)
VALUES ('00000000-0000-4000-8000-000000000001', 'Azienda Demo', 'azienda-demo', 'active')
ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, status = EXCLUDED.status;

INSERT INTO pbx_connector_configurations (
  id, tenant_id, type, name, sip_host, sip_port, transport, authentication_mode,
  caller_id_policy, dial_prefix, timeout_seconds, codec_preferences, config_json
) VALUES (
  '10000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000001',
  'generic_sip', 'Local mock PBX', 'mock-pbx', 5060, 'udp', 'ip',
  '{"from":"original","pai":true,"rpid":false}'::jsonb,
  '880', 20, ARRAY['PCMA','PCMU'],
  '{"gateway_name":"pbx","allowed_destination_pattern":"^[0-9]{3}$"}'::jsonb
) ON CONFLICT (id) DO UPDATE SET sip_host = EXCLUDED.sip_host, config_json = EXCLUDED.config_json;

INSERT INTO departments (id, tenant_id, name, aliases) VALUES
  ('20000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','Amministrazione',ARRAY['amministrativo','fatture','contabilita']),
  ('20000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','Commerciale',ARRAY['vendite','sales']),
  ('20000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000001','Assistenza',ARRAY['supporto','assistenza tecnica']),
  ('20000000-0000-4000-8000-000000000004','00000000-0000-4000-8000-000000000001','Direzione',ARRAY['direttore','direttrice'])
ON CONFLICT (id) DO UPDATE SET aliases = EXCLUDED.aliases;

INSERT INTO destinations (
  id, tenant_id, type, label, pbx_connector_id, internal_extension, dial_string,
  timeout_seconds, active
) VALUES
  ('30000000-0000-4000-8000-000000000201','00000000-0000-4000-8000-000000000001','extension','Mario Rossi','10000000-0000-4000-8000-000000000001','201','201',15,true),
  ('30000000-0000-4000-8000-000000000202','00000000-0000-4000-8000-000000000001','extension','Laura Bianchi','10000000-0000-4000-8000-000000000001','202','202',10,true),
  ('30000000-0000-4000-8000-000000000203','00000000-0000-4000-8000-000000000001','extension','Luca Verdi','10000000-0000-4000-8000-000000000001','203','203',8,true),
  ('30000000-0000-4000-8000-000000000204','00000000-0000-4000-8000-000000000001','extension','Anna Neri','10000000-0000-4000-8000-000000000001','204','204',10,true),
  ('30000000-0000-4000-8000-000000000600','00000000-0000-4000-8000-000000000001','queue','Coda Amministrazione','10000000-0000-4000-8000-000000000001','600','600',25,true),
  ('30000000-0000-4000-8000-000000000700','00000000-0000-4000-8000-000000000001','queue','Coda Commerciale','10000000-0000-4000-8000-000000000001','700','700',25,true),
  ('30000000-0000-4000-8000-000000000900','00000000-0000-4000-8000-000000000001','operator','Operatore generale','10000000-0000-4000-8000-000000000001','900','900',30,true),
  ('30000000-0000-4000-8000-000000000999','00000000-0000-4000-8000-000000000001','voicemail','Voicemail generale','10000000-0000-4000-8000-000000000001','999','999',30,true)
ON CONFLICT (id) DO UPDATE SET active = EXCLUDED.active, dial_string = EXCLUDED.dial_string;

UPDATE destinations SET fallback_destination_id = CASE id
  WHEN '30000000-0000-4000-8000-000000000201'::uuid THEN '30000000-0000-4000-8000-000000000600'::uuid
  WHEN '30000000-0000-4000-8000-000000000202'::uuid THEN '30000000-0000-4000-8000-000000000700'::uuid
  WHEN '30000000-0000-4000-8000-000000000203'::uuid THEN '30000000-0000-4000-8000-000000000900'::uuid
  WHEN '30000000-0000-4000-8000-000000000204'::uuid THEN '30000000-0000-4000-8000-000000000900'::uuid
  WHEN '30000000-0000-4000-8000-000000000600'::uuid THEN '30000000-0000-4000-8000-000000000900'::uuid
  WHEN '30000000-0000-4000-8000-000000000700'::uuid THEN '30000000-0000-4000-8000-000000000900'::uuid
  WHEN '30000000-0000-4000-8000-000000000900'::uuid THEN '30000000-0000-4000-8000-000000000999'::uuid
  ELSE fallback_destination_id
END
WHERE tenant_id = '00000000-0000-4000-8000-000000000001';

UPDATE departments SET fallback_destination_id = CASE name
  WHEN 'Amministrazione' THEN '30000000-0000-4000-8000-000000000600'::uuid
  WHEN 'Commerciale' THEN '30000000-0000-4000-8000-000000000700'::uuid
  WHEN 'Assistenza' THEN '30000000-0000-4000-8000-000000000900'::uuid
  WHEN 'Direzione' THEN '30000000-0000-4000-8000-000000000900'::uuid
END
WHERE tenant_id = '00000000-0000-4000-8000-000000000001';

INSERT INTO employees (
  id, tenant_id, first_name, last_name, display_name, email, role, department_id, active, aliases
) VALUES
  ('40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','Mario','Rossi','Mario Rossi','mario.rossi@example.test','Contabilita','20000000-0000-4000-8000-000000000001',true,ARRAY['Mario','Rossi','ufficio fatture']),
  ('40000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','Laura','Bianchi','Laura Bianchi','laura.bianchi@example.test','Vendite','20000000-0000-4000-8000-000000000002',true,ARRAY['Laura','commerciale','vendite']),
  ('40000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000001','Luca','Verdi','Luca Verdi','luca.verdi@example.test','Tecnico','20000000-0000-4000-8000-000000000003',true,ARRAY['Luca','supporto','assistenza tecnica']),
  ('40000000-0000-4000-8000-000000000004','00000000-0000-4000-8000-000000000001','Anna','Neri','Anna Neri','anna.neri@example.test','Direttrice','20000000-0000-4000-8000-000000000004',true,ARRAY['Anna','direzione','direttrice'])
ON CONFLICT (id) DO UPDATE SET aliases = EXCLUDED.aliases, active = EXCLUDED.active;

INSERT INTO employee_destinations (tenant_id, employee_id, destination_id, priority) VALUES
  ('00000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000201',0),
  ('00000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000202',0),
  ('00000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000003','30000000-0000-4000-8000-000000000203',0),
  ('00000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000004','30000000-0000-4000-8000-000000000204',0)
ON CONFLICT DO NOTHING;

INSERT INTO called_number_mappings (tenant_id, called_number, source_trunk)
VALUES ('00000000-0000-4000-8000-000000000001', '+390212345678', 'carrier_demo')
ON CONFLICT (called_number, source_trunk) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, active = true;

UPDATE tenants SET
  default_pbx_connector_id = '10000000-0000-4000-8000-000000000001',
  default_fallback_destination_id = '30000000-0000-4000-8000-000000000900'
WHERE id = '00000000-0000-4000-8000-000000000001';

INSERT INTO call_sessions (
  id, external_call_id, sip_call_id, correlation_id, tenant_id, caller_id,
  called_number, source_trunk, status, metadata
) VALUES (
  '50000000-0000-4000-8000-000000000001', 'call-123', 'sip-demo-call-123',
  '60000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001',
  '+393331234567', '+390212345678', 'carrier_demo', 'AI_CONNECTED', '{"seeded":true}'::jsonb
) ON CONFLICT (tenant_id, external_call_id) DO NOTHING;

COMMIT;
