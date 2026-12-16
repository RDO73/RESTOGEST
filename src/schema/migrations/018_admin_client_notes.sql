-- =====================================================================
-- Migration 018 : notes internes de l'administration sur un client (Super-Admin lot 2).
-- docs/chantier-espaces/SUPER-ADMIN-LOT2-PLAN.md § 2.4 et § 5.
--
-- Migration ADDITIVE et réversible (rollback_018_admin_client_notes.sql) :
--  - une table nouvelle, admin_client_notes ; aucune ligne existante modifiée, aucune colonne ajoutée
--    aux tables des restaurants ;
--  - une note ne se modifie ni ne se supprime jamais : elle peut seulement être MASQUÉE une fois
--    (hidden_at / hidden_by), comme le journal (décision Q4 du 16/12/2026) ;
--  - table fermée au rôle applicatif des restaurants (restogest_app), comme toutes les tables admin_*.
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.admin_client_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
    admin_user_id UUID NOT NULL REFERENCES public.admin_users(id) ON DELETE RESTRICT,
    body TEXT NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 2000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    hidden_at TIMESTAMPTZ,
    hidden_by UUID REFERENCES public.admin_users(id) ON DELETE RESTRICT,
    CONSTRAINT admin_client_notes_hidden_pair CHECK ((hidden_at IS NULL) = (hidden_by IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_admin_client_notes_company
    ON public.admin_client_notes(company_id, created_at DESC);

-- Jamais modifiable ni supprimable : seul le masquage (une fois) est permis.
CREATE OR REPLACE FUNCTION public.trg_admin_client_notes_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Une note interne ne se supprime jamais : elle peut seulement être masquée';
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.admin_user_id IS DISTINCT FROM OLD.admin_user_id
       OR NEW.body IS DISTINCT FROM OLD.body
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'Une note interne ne se modifie jamais : écrivez une nouvelle note';
    END IF;
    IF OLD.hidden_at IS NOT NULL THEN
        RAISE EXCEPTION 'Cette note est déjà masquée';
    END IF;
    IF NEW.hidden_at IS NULL OR NEW.hidden_by IS NULL THEN
        RAISE EXCEPTION 'Seul le masquage d''une note est permis';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_admin_client_notes_guard ON public.admin_client_notes;
CREATE TRIGGER trg_admin_client_notes_guard
BEFORE UPDATE OR DELETE ON public.admin_client_notes
FOR EACH ROW EXECUTE FUNCTION public.trg_admin_client_notes_guard();

-- Droits : comme les tables admin_* de la 017 (refus total pour le rôle applicatif).
DO $$
BEGIN
    REVOKE ALL ON public.admin_client_notes FROM PUBLIC;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_app') THEN
        REVOKE ALL ON public.admin_client_notes FROM restogest_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'restogest_admin') THEN
        GRANT ALL PRIVILEGES ON public.admin_client_notes TO restogest_admin;
    END IF;
    ALTER TABLE public.admin_client_notes ENABLE ROW LEVEL SECURITY;
END $$;
