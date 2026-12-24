CREATE TABLE host_power (
  id INTEGER PRIMARY KEY CHECK(id=1),
  revision INTEGER NOT NULL DEFAULT 0,
  keep_awake INTEGER NOT NULL DEFAULT 0 CHECK(keep_awake IN (0,1)),
  display_awake INTEGER NOT NULL DEFAULT 0 CHECK(display_awake IN (0,1)),
  closed_lid INTEGER NOT NULL DEFAULT 0 CHECK(closed_lid IN (0,1)),
  suspension TEXT,
  CHECK(keep_awake=1 OR (display_awake=0 AND closed_lid=0))
);
INSERT INTO host_power(id) VALUES(1);

CREATE TABLE host_update (
  id INTEGER PRIMARY KEY CHECK(id=1),
  operation_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  target_revision TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('draining','building','restarting','completed','failed','interrupted')),
  failure_code TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
