ALTER TABLE formulas ADD COLUMN IF NOT EXISTS uses_clock boolean NOT NULL DEFAULT false;

UPDATE formulas
SET uses_clock = true
WHERE ast::text ~ '"name"[[:space:]]*:[[:space:]]*"(TODAY|NOW)"';

WITH RECURSIVE hit AS (
  SELECT id, column_id
  FROM formulas
  WHERE uses_clock
  UNION
  SELECT f.id, f.column_id
  FROM formulas f
  JOIN formula_dependencies d ON d.formula_id = f.id
  JOIN hit h ON h.column_id = d.column_id
  WHERE d.column_id IS NOT NULL
)
UPDATE formulas
SET uses_clock = true
WHERE id IN (SELECT id FROM hit);
