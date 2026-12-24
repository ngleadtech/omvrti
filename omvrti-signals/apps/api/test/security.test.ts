// Guards against input anyone can send: hostile HTML, a crafted sign-in link and open sign-up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isProvider } from "../../web/src/providers.js";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { emailText, plainText } from "../src/text.js";

test("hostile HTML is read quickly", () => {
  const started = Date.now();
  for (const unit of ["<", "<!--", "<style>", "<br", "<div>", "<a x=\"", "&"]) {
    const html = unit.repeat(Math.ceil(2_000_000 / unit.length));
    emailText({ contentType: "html", content: html });
    plainText(html);
  }
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
});

test("ordinary text survives, and scripts and styles do not", () => {
  assert.equal(plainText("a < b and c > d"), "a < b and c > d");
  assert.equal(emailText({ contentType: "HTML", content: "<p>5 &lt; 6</p><script>bad()</script><p>&euro;</p>" }), "5 < 6\n€");
  assert.equal(emailText({ contentType: "html", content: "<head><title>t</title><body><p>kept</p>" }), "kept");
});

test("the sign-in return link can only name a known provider", () => {
  for (const name of ["google", "microsoft", "slack"]) assert.ok(isProvider(name));
  for (const name of [null, "", "../assistant-key/revoke?", "../signals/x/disconnect?", "Google"]) {
    assert.ok(!isProvider(name), String(name));
  }
});

test("only invited addresses can register; accounts that exist can still sign in", async () => {
  const db = await openDb(process.env.TEST_DATABASE_URL);
  const secret = "s".repeat(40);
  const open = await buildApp({ db, jwtSecret: secret });
  const invited = await buildApp({ db, jwtSecret: secret, allowedEmails: [" Invited@Signup.example "] });
  const closed = await buildApp({ db, jwtSecret: secret, allowedEmails: [] });
  const post = (app: typeof open, path: "register" | "login", email: string) =>
    app.inject({ method: "POST", url: `/api/v1/auth/${path}`, payload: { email, password: "test-password-1" } });
  try {
    assert.equal((await post(open, "register", "earlier@signup.example")).statusCode, 201);
    const refused = await post(invited, "register", "stranger@signup.example");
    assert.equal(refused.statusCode, 403);
    assert.match(refused.json().message, /invitation/);
    assert.equal((await post(invited, "register", "invited@signup.example")).statusCode, 201);
    assert.equal((await post(closed, "register", "anyone@signup.example")).statusCode, 403);
    assert.equal((await post(closed, "login", "earlier@signup.example")).statusCode, 200);
  } finally {
    await db.query("delete from users where email like '%@signup.example'");
    for (const app of [open, invited, closed]) await app.close();
    await db.close();
  }
});
