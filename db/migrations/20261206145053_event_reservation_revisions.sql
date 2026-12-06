-- Create "event_reservation_revisions" table
CREATE TABLE "public"."event_reservation_revisions" (
  "tenant_id" uuid NOT NULL,
  "event_id" uuid NOT NULL,
  "revision" bigint NOT NULL,
  PRIMARY KEY ("tenant_id", "event_id"),
  CONSTRAINT "event_reservation_revisions_tenant_event_fkey" FOREIGN KEY ("tenant_id", "event_id") REFERENCES "public"."events" ("tenant_id", "id") ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT "event_reservation_revisions_revision_positive" CHECK (revision > 0)
);

ALTER TABLE public.event_reservation_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_reservation_revisions FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  EXECUTE format(
    'CREATE POLICY event_reservation_revisions_owner_access ON public.event_reservation_revisions TO %I USING (true) WITH CHECK (true)',
    current_user
  );
END
$$;
CREATE POLICY event_reservation_revisions_runtime_read
  ON public.event_reservation_revisions
  FOR SELECT TO queue_pilot_runtime
  USING (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    AND event_id = NULLIF(current_setting('app.event_id', true), '')::uuid
  );
REVOKE ALL ON public.event_reservation_revisions FROM PUBLIC, queue_pilot_runtime;
GRANT SELECT ON public.event_reservation_revisions TO queue_pilot_runtime;

CREATE FUNCTION public.advance_event_reservation_revision()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  target_tenant_id uuid;
  target_event_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'events' THEN
    target_tenant_id := NEW.tenant_id;
    target_event_id := NEW.id;
  ELSIF TG_OP = 'DELETE' THEN
    target_tenant_id := OLD.tenant_id;
    target_event_id := OLD.event_id;
  ELSE
    target_tenant_id := NEW.tenant_id;
    target_event_id := NEW.event_id;
  END IF;

  INSERT INTO public.event_reservation_revisions (tenant_id, event_id, revision)
  VALUES (target_tenant_id, target_event_id, 1)
  ON CONFLICT (tenant_id, event_id) DO UPDATE
  SET revision = public.event_reservation_revisions.revision + 1;
  RETURN NULL;
END
$function$;
REVOKE ALL ON FUNCTION public.advance_event_reservation_revision() FROM PUBLIC, queue_pilot_runtime;

CREATE CONSTRAINT TRIGGER event_reservation_revisions_tickets
  AFTER INSERT OR UPDATE OR DELETE ON public.tickets
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_event_reservation_revision();
CREATE CONSTRAINT TRIGGER event_reservation_revisions_print_jobs
  AFTER INSERT OR UPDATE OR DELETE ON public.print_jobs
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_event_reservation_revision();
CREATE CONSTRAINT TRIGGER event_reservation_revisions_events
  AFTER INSERT OR UPDATE ON public.events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_event_reservation_revision();
