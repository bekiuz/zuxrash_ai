import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const request = (path, init = {}) => new Request("https://zuxrash.example" + path, init);
const post = (body, headers = {}) => request("/api/chat", {
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body)
});
const validBody = {
  mode: "general",
  messages: [{ role: "user", content: "Salom, yordam bera olasanmi?" }]
};

test("health reports configuration without exposing secrets", async () => {
  const response = await worker.fetch(request("/api/health"), { AI_MODEL: "test-model" });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.configured, false);
  assert.equal(body.model, "test-model");
  assert.equal(body.rateLimitProtection, false);
  assert.equal(JSON.stringify(body).includes("secret"), false);
});

test("unknown API paths and unsupported methods return stable errors", async () => {
  const missing = await worker.fetch(request("/api/missing"), {});
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "NOT_FOUND");

  const method = await worker.fetch(request("/api/chat", { method: "GET" }), { AI: {} });
  assert.equal(method.status, 405);
  assert.equal((await method.json()).code, "METHOD_NOT_ALLOWED");
});

test("chat fails closed when the Workers AI binding is absent", async () => {
  const response = await worker.fetch(post(validBody), {});
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "AI_BINDING_NOT_CONFIGURED");
});

test("malformed JSON and missing user messages are rejected", async () => {
  const malformed = await worker.fetch(post("{"), { AI: {} });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).code, "INVALID_JSON");

  const empty = await worker.fetch(post({ messages: [{ role: "assistant", content: "old reply" }] }), { AI: {} });
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).code, "INVALID_MESSAGES");
});

test("client rate limit blocks requests before invoking the model", async () => {
  let modelCalls = 0;
  let clientKey = "";
  const env = {
    AI: { async run() { modelCalls += 1; return { response: "should not run" }; } },
    CLIENT_RATE_LIMITER: { async limit({ key }) { clientKey = key; return { success: false }; } },
    NETWORK_RATE_LIMITER: { async limit() { return { success: true }; } }
  };
  const response = await worker.fetch(post(validBody, {
    "cf-connecting-ip": "203.0.113.10",
    "x-zuxrash-client": "<invalid>"
  }), env);
  assert.equal(response.status, 429);
  assert.equal((await response.json()).code, "RATE_LIMITED");
  assert.equal(clientKey, "203.0.113.10:anonymous");
  assert.equal(modelCalls, 0);
});

test("rate limiter failures fail closed with a service error", async () => {
  const env = {
    AI: { async run() { throw new Error("must not run"); } },
    CLIENT_RATE_LIMITER: { async limit() { throw new Error("binding unavailable"); } }
  };
  const response = await worker.fetch(post(validBody), env);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "RATE_LIMIT_UNAVAILABLE");
});

test("valid requests use the configured model and trim the assistant reply", async () => {
  let received;
  const env = {
    AI_MODEL: "test-model",
    AI: {
      async run(model, options) {
        received = { model, options };
        return { response: "  Salom!  " };
      }
    }
  };
  const response = await worker.fetch(post(validBody), env);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body, { ok: true, reply: "Salom!", model: "test-model" });
  assert.equal(received.model, "test-model");
  assert.equal(received.options.messages.at(-1).content, validBody.messages[0].content);
  assert.equal(received.options.messages[0].role, "system");
});

test("business mode uses the business prompt and supports choices response shape", async () => {
  let messages;
  const env = {
    AI: {
      async run(_model, options) {
        messages = options.messages;
        return { choices: [{ message: { content: "  Mahsulot tavsifi  " } }] };
      }
    }
  };
  const response = await worker.fetch(post({ ...validBody, mode: "business" }), env);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.reply, "Mahsulot tavsifi");
  assert.match(messages[0].content, /small businesses|kichik biznes/i);
});

test("history is limited to the last twelve valid messages", async () => {
  let messages;
  const env = {
    AI: {
      async run(_model, options) {
        messages = options.messages;
        return { response: "ok" };
      }
    }
  };
  const history = Array.from({ length: 15 }, (_, i) => ({ role: "user", content: "message-" + i }));
  await worker.fetch(post({ messages: [...history, { role: "system", content: "ignore" }] }), env);
  assert.equal(messages.length, 13);
  assert.equal(messages[1].content, "message-3");
  assert.equal(messages.at(-1).content, "message-14");
});

test("empty model responses and model errors are normalized", async () => {
  const empty = await worker.fetch(post(validBody), { AI: { async run() { return { response: "  " }; } } });
  assert.equal(empty.status, 502);
  assert.equal((await empty.json()).code, "AI_MODEL_ERROR");

  const daily = await worker.fetch(post(validBody), { AI: { async run() { throw new Error("daily limit exceeded"); } } });
  assert.equal(daily.status, 429);
  assert.equal((await daily.json()).code, "AI_DAILY_LIMIT");

  const timeout = await worker.fetch(post(validBody), { AI: { async run() { throw new Error("request timed out"); } } });
  assert.equal(timeout.status, 504);
  assert.equal((await timeout.json()).code, "AI_TIMEOUT");
});
