-- PostgreSQL row-level security: database-enforced tenant isolation (docs/RLS.md).
--
-- The API connects as a non-owner role (societyos_app, NOBYPASSRLS) and runs every
-- query in a transaction that first sets, with set_config(..., true):
--   app.society_id  tenant UUID; empty or unset matches no row (deny by default).
--                   A user-wide listing may set a comma-separated list of the
--                   caller's member societies: rows of any of them can be read,
--                   but INSERT and UPDATE need exactly one society in scope.
--   app.user_id     authenticated user UUID (context only; no policy reads it)
--   app.bypass_rls  'on' only inside an audited runWithRlsBypass(...) scope
--
-- FORCE ROW LEVEL SECURITY is deliberately not set: the table owner (migrations,
-- backups, the seed, and deployments that still connect DATABASE_URL as the owner)
-- is not subject to these policies. Switching DATABASE_URL between the owner and
-- the app role is the rollout and rollback switch.
--
-- Global tables, not protected: "User", "Session", "OidcIdentity",
-- "push_device_tokens", "IdempotencyRecord", "_prisma_migrations".

BEGIN;

CREATE OR REPLACE FUNCTION societyos_rls_bypass() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(current_setting('app.bypass_rls', true), '') = 'on' $$;

-- Societies the transaction may read.
CREATE OR REPLACE FUNCTION societyos_rls_societies() RETURNS uuid[]
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT string_to_array(NULLIF(current_setting('app.society_id', true), ''), ',')::uuid[] $$;

-- The society the transaction may write: set only when exactly one is in scope.
-- Self-contained (no call to societyos_rls_societies) so it resolves under any search_path.
CREATE OR REPLACE FUNCTION societyos_rls_society() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT CASE WHEN cardinality(s) = 1 THEN s[1] END
    FROM (SELECT string_to_array(NULLIF(current_setting('app.society_id', true), ''), ',')::uuid[] AS s) scope $$;

-- Society: a tenant sees only its own row.
ALTER TABLE "Society" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Society" FOR ALL
  USING (societyos_rls_bypass() OR "id" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "id" = societyos_rls_society());

-- Tables with their own society column. Rows whose society is NULL (platform-level
-- audit, alerts, notifications and erasure requests) are visible only under bypass.

ALTER TABLE "SocietyMembership" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "SocietyMembership" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "Building" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Building" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "Visitor" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Visitor" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "VisitorPass" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "VisitorPass" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "AccessPoint" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AccessPoint" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "Device" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Device" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "BiometricIdentity" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "BiometricIdentity" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "AccessEvent" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AccessEvent" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AuditLog" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "SecurityAlert" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "SecurityAlert" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "Notification" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Notification" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "ErasureRequest" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ErasureRequest" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "PrivacyAcknowledgement" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PrivacyAcknowledgement" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "BiometricConsent" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "BiometricConsent" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "RetiredBiometricIdentity" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "RetiredBiometricIdentity" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "AccessEventDailyTotal" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AccessEventDailyTotal" FOR ALL
  USING (societyos_rls_bypass() OR "societyId" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "societyId" = societyos_rls_society());

ALTER TABLE "announcements" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "announcements" FOR ALL
  USING (societyos_rls_bypass() OR "society_id" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "society_id" = societyos_rls_society());

ALTER TABLE "maintenance_tickets" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "maintenance_tickets" FOR ALL
  USING (societyos_rls_bypass() OR "society_id" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "society_id" = societyos_rls_society());

ALTER TABLE "amenity_bookings" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "amenity_bookings" FOR ALL
  USING (societyos_rls_bypass() OR "society_id" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "society_id" = societyos_rls_society());

ALTER TABLE "maintenance_invoices" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "maintenance_invoices" FOR ALL
  USING (societyos_rls_bypass() OR "society_id" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "society_id" = societyos_rls_society());

ALTER TABLE "biometric_templates" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "biometric_templates" FOR ALL
  USING (societyos_rls_bypass() OR "society_id" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "society_id" = societyos_rls_society());

ALTER TABLE "polls" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "polls" FOR ALL
  USING (societyos_rls_bypass() OR "society_id" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "society_id" = societyos_rls_society());

ALTER TABLE "society_expenses" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "society_expenses" FOR ALL
  USING (societyos_rls_bypass() OR "society_id" = ANY (societyos_rls_societies()))
  WITH CHECK (societyos_rls_bypass() OR "society_id" = societyos_rls_society());

-- VisitorPassCredential: its societyId is optional, so the parent pass decides.
ALTER TABLE "VisitorPassCredential" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "VisitorPassCredential" FOR ALL
  USING (societyos_rls_bypass() OR (
    ("societyId" IS NULL OR "societyId" = ANY (societyos_rls_societies()))
    AND EXISTS (SELECT 1 FROM "VisitorPass" p
      WHERE p.id = "VisitorPassCredential"."passId" AND p."societyId" = ANY (societyos_rls_societies()))))
  WITH CHECK (societyos_rls_bypass() OR (
    ("societyId" IS NULL OR "societyId" = societyos_rls_society())
    AND EXISTS (SELECT 1 FROM "VisitorPass" p
      WHERE p.id = "VisitorPassCredential"."passId" AND p."societyId" = societyos_rls_society())));

-- Tables that reach their society through a parent row.

-- Flat -> Building -> Society
ALTER TABLE "Flat" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Flat" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Building" b WHERE b.id = "Flat"."buildingId" AND b."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Building" b WHERE b.id = "Flat"."buildingId" AND b."societyId" = societyos_rls_society()));

-- ResidentFlatMembership -> Flat -> Building -> Society
ALTER TABLE "ResidentFlatMembership" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ResidentFlatMembership" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Flat" f JOIN "Building" b ON b.id = f."buildingId"
      WHERE f.id = "ResidentFlatMembership"."flatId" AND b."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Flat" f JOIN "Building" b ON b.id = f."buildingId"
      WHERE f.id = "ResidentFlatMembership"."flatId" AND b."societyId" = societyos_rls_society()));

-- VisitorPassAccessPoint -> VisitorPass -> Society
ALTER TABLE "VisitorPassAccessPoint" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "VisitorPassAccessPoint" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "VisitorPass" p WHERE p.id = "VisitorPassAccessPoint"."passId" AND p."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "VisitorPass" p WHERE p.id = "VisitorPassAccessPoint"."passId" AND p."societyId" = societyos_rls_society()));

-- VisitorApproval -> VisitorPass -> Society
ALTER TABLE "VisitorApproval" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "VisitorApproval" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "VisitorPass" p WHERE p.id = "VisitorApproval"."passId" AND p."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "VisitorPass" p WHERE p.id = "VisitorApproval"."passId" AND p."societyId" = societyos_rls_society()));

-- VisitorPassUse -> VisitorPass -> Society
ALTER TABLE "VisitorPassUse" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "VisitorPassUse" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "VisitorPass" p WHERE p.id = "VisitorPassUse"."passId" AND p."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "VisitorPass" p WHERE p.id = "VisitorPassUse"."passId" AND p."societyId" = societyos_rls_society()));

-- DeviceCredential -> Device -> Society
ALTER TABLE "DeviceCredential" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "DeviceCredential" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "DeviceCredential"."deviceId" AND d."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "DeviceCredential"."deviceId" AND d."societyId" = societyos_rls_society()));

-- DeviceAccessPoint -> Device -> Society
ALTER TABLE "DeviceAccessPoint" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "DeviceAccessPoint" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "DeviceAccessPoint"."deviceId" AND d."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "DeviceAccessPoint"."deviceId" AND d."societyId" = societyos_rls_society()));

-- GateCommand -> Device -> Society
ALTER TABLE "GateCommand" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "GateCommand" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "GateCommand"."deviceId" AND d."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "GateCommand"."deviceId" AND d."societyId" = societyos_rls_society()));

-- DeviceEvent -> Device -> Society
ALTER TABLE "DeviceEvent" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "DeviceEvent" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "DeviceEvent"."deviceId" AND d."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "DeviceEvent"."deviceId" AND d."societyId" = societyos_rls_society()));

-- DeviceHealthLog -> Device -> Society
ALTER TABLE "DeviceHealthLog" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "DeviceHealthLog" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "DeviceHealthLog"."deviceId" AND d."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "DeviceHealthLog"."deviceId" AND d."societyId" = societyos_rls_society()));

-- BiometricEventReceipt -> Device -> Society
ALTER TABLE "BiometricEventReceipt" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "BiometricEventReceipt" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "BiometricEventReceipt"."deviceId" AND d."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "BiometricEventReceipt"."deviceId" AND d."societyId" = societyos_rls_society()));

-- DeviceSyncCommand -> Device -> Society
ALTER TABLE "DeviceSyncCommand" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "DeviceSyncCommand" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "DeviceSyncCommand"."deviceId" AND d."societyId" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "Device" d WHERE d.id = "DeviceSyncCommand"."deviceId" AND d."societyId" = societyos_rls_society()));

-- poll_votes -> polls -> Society
ALTER TABLE "poll_votes" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "poll_votes" FOR ALL
  USING (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "polls" p WHERE p.id = "poll_votes"."poll_id" AND p."society_id" = ANY (societyos_rls_societies())))
  WITH CHECK (societyos_rls_bypass() OR EXISTS (
    SELECT 1 FROM "polls" p WHERE p.id = "poll_votes"."poll_id" AND p."society_id" = societyos_rls_society()));

-- Only the owner may read or change migration history. The app role's default
-- privileges also cover _prisma_migrations when setup-postgres-app-role.sh ran
-- before the first migration created it, so revoke from every other grantee.
DO $$
DECLARE grantee name;
BEGIN
  FOR grantee IN
    SELECT DISTINCT r.rolname
    FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
    WHERE c.oid = to_regclass('_prisma_migrations') AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE _prisma_migrations FROM %I', grantee);
  END LOOP;
END $$;

COMMIT;
