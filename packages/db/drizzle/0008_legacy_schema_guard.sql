-- With the default "$user", public search path and the bord role, Board
-- created its tables in bord. Migration 0006 checked only public.
DO $$
BEGIN
  IF to_regclass('bord.board_messages') IS NOT NULL THEN
    IF EXISTS (SELECT FROM bord.board_messages) THEN
      IF to_regclass('public.board_messages') IS NOT NULL THEN
        IF EXISTS (SELECT FROM public.board_messages) THEN
          RAISE EXCEPTION 'Both bord and public contain Board messages. Resolve the source schema before upgrading.';
        END IF;
      END IF;
      INSERT INTO bord.worker_cursors(name, position)
        SELECT 'legacy-import', CASE WHEN EXISTS (
          SELECT FROM bord.worker_cursors WHERE name = 'legacy-snapshot'
        ) THEN '1' ELSE '0' END
        ON CONFLICT (name) DO NOTHING;
    END IF;
  END IF;
END $$;
