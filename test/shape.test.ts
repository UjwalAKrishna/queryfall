import assert from "node:assert/strict";
import { test } from "node:test";
import { redisShape, scanSql, urlShape } from "../src/shape.ts";

const shape = (sql: string) => scanSql(sql).shape;

test("values become placeholders", () => {
  assert.equal(
    shape(
      "SELECT * FROM users WHERE id = 42 AND name = 'O''Brien' AND score > 1.5e3",
    ),
    "SELECT * FROM users WHERE id = ? AND name = ? AND score > ?",
  );
  assert.equal(shape("SELECT $1, $2::int"), "SELECT ?, ?::int");
  assert.equal(
    shape("SELECT E'it\\'s', $tag$ a 'b' $tag$, $$x$$"),
    "SELECT ?, ?, ?",
  );
});

test("names that contain digits or quotes are kept", () => {
  assert.equal(
    shape('SELECT t1.col2 FROM "Table 7" t1'),
    'SELECT t1.col2 FROM "Table 7" t1',
  );
  assert.equal(shape('SELECT "it""s 5"'), 'SELECT "it""s 5"');
});

test("lists of any length have the same shape", () => {
  const expected = "SELECT * FROM t WHERE id IN (?, ...)";
  assert.equal(shape("SELECT * FROM t WHERE id IN (1, 2)"), expected);
  assert.equal(shape("SELECT * FROM t WHERE id IN ($1,$2,$3,$4)"), expected);
  assert.equal(
    shape("INSERT INTO t VALUES (1, 'a'), (2, 'b')"),
    shape("INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd')"),
  );
});

test("whitespace, comments and a trailing semicolon do not matter", () => {
  const { shape: result, comments } = scanSql(
    "/* outer /* nested */ traceparent='00-abc' */ SELECT  1 -- tail\n FROM t ;",
  );
  assert.equal(result, "SELECT ? FROM t");
  assert.deepEqual(comments, [
    " outer /* nested */ traceparent='00-abc' ",
    " tail",
  ]);
});

test("comment markers inside strings are not comments", () => {
  assert.deepEqual(scanSql("SELECT '/* no */ -- no', \"--x\""), {
    shape: 'SELECT ?, "--x"',
    comments: [],
  });
});

test("unterminated input ends the scan", () => {
  for (const sql of [
    "SELECT 'abc",
    "SELECT /* x",
    'SELECT "x',
    "SELECT $a$ x",
    "SELECT E'\\",
  ]) {
    assert.ok(shape(sql).startsWith("SELECT"), sql);
  }
});

test("redis keys with different ids have the same shape", () => {
  assert.equal(redisShape(["get", "user:42:name"]), "GET user:*:name");
  assert.equal(
    redisShape(["GET", "s:5f2b1c9e-0b1a-4c3d-9e8f-001122334455"]),
    "GET s:*",
  );
  assert.equal(redisShape(["SET", "a", "1"]), "SET a ...");
  assert.equal(redisShape(["ping"]), "PING");
});

test("urls lose ids and query values", () => {
  assert.equal(
    urlShape("GET", "http://api.test/users/42/posts?page=3&token=secret"),
    "GET http://api.test/users/*/posts?page=?&token=?",
  );
});
