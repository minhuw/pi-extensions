PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO settings VALUES('config','{"enabled":true,"dailyLimit":35,"excluded":["vendor/off"]}');
CREATE TABLE actions (
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
      status TEXT DEFAULT 'error', detail TEXT DEFAULT 'Interrupted before completion.',
      source TEXT DEFAULT '', closest TEXT, samples INTEGER DEFAULT 0, suite TEXT, answers TEXT
    , evidence TEXT);
INSERT INTO actions VALUES(1,'vendor/team/example','check',1767225600000,'unknown','Published Bank (no independent local source with 10 rounds). 7-day test ≥1, reference ≥100 per prompt. Need ≥10 each.','Published Bank',NULL,5,'c07d99fbb79f9f96e1dea130b76e92d47c99cd2f45117249a2b77972ffc3a480','["yes","yes","yes","yes","yes"]','{"type":"short","minimum":10,"windowDays":7,"tolerance":0.3,"alert":0.0001,"probes":[{"key":"key0","testN":1,"refN":100},{"key":"key1","testN":1,"refN":100},{"key":"key2","testN":1,"refN":100},{"key":"key3","testN":1,"refN":100},{"key":"key4","testN":1,"refN":100}]}');
INSERT INTO actions VALUES(2,'openrouter/team/example','reference',1767225601000,'unknown','Local reference for example. 5 answers in 30 days, 50 needed.','openrouter/team/example',NULL,5,'c07d99fbb79f9f96e1dea130b76e92d47c99cd2f45117249a2b77972ffc3a480','["yes","yes","yes","yes","yes"]',NULL);
INSERT INTO actions VALUES(3,'vendor/team/example','deep',1767225602000,'mismatch','Closest to other at 99.0%.','Dubias','other',3,NULL,NULL,'{"type":"deep","expected":"example"}');
INSERT INTO actions VALUES(4,'vendor/second','check',1767225603000,'error','Gateway route could not be verified.','',NULL,0,NULL,NULL,NULL);
CREATE TABLE attempts (
      seq INTEGER PRIMARY KEY, action INTEGER REFERENCES actions(seq) ON DELETE CASCADE,
      at INTEGER NOT NULL, input INTEGER DEFAULT 0, output INTEGER DEFAULT 0
    , verified INTEGER, served TEXT);
INSERT INTO attempts VALUES(1,1,1767225600000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(2,1,1767225600000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(3,1,1767225600000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(4,1,1767225600000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(5,1,1767225600000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(6,2,1767225601000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(7,2,1767225601000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(8,2,1767225601000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(9,2,1767225601000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(10,2,1767225601000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(11,3,1767225602000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(12,3,1767225602000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(13,3,1767225602000,11,2,1,'vendor/served-1');
INSERT INTO attempts VALUES(14,4,1767225603000,7,1,NULL,NULL);
CREATE INDEX rounds ON actions(kind, id, at);
CREATE INDEX by_action ON attempts(action);
CREATE INDEX by_time ON attempts(at);
COMMIT;
