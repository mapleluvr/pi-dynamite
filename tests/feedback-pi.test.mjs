import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { listenHttp } from "./helpers/listen-http.mjs";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

// Real Pi, isolated HOME and local-only synthetic provider. No default resources.
test("Pi sends request-only tool annotations and batches reduce without changing the Session", () =>
  run(false));
test("Pi: a separately loaded plugin executes once, then its spent call is folded out of the request", () =>
  run(true));

test("Pi: eligible old evidence and current pressure share one review in the outgoing request", () =>
  run(false, true));

test("Pi: a phase option shares the pressure review only when ctx_compress is available", () =>
  run(false, "phase"));

test("Pi: pair replacement, restart, search-to-expand and direct field read preserve the plugin result", () =>
  run(true, false, true));

test("Pi: a spent result still leads to a Pair edit reminder and remains omitted on replay", () =>
  run(true, false, "remaining"));

test("Pi: an explicit Dynamite profile owns configuration and sidecars without moving Pi's agent directory", () =>
  run(false, false, false, true));

for (const target of ["keep", "raise"]) {
  test("Pi: upcoming pressure is visible before application; " + target + " target", () =>
    run(false, false, false, false, target));
}

async function run(plugin, pressure = false, edit = false, scoped = false, target) {
  const script = "unique-plugin-input " + "hi ".repeat(9000);
  const cwd = await mkdtemp(join(tmpdir(), "dy-feedback-"));
  const requests = [];
  const server = createServer(async (request, response) => {
    let data = "";
    for await (const chunk of request) data += chunk;
    requests.push(JSON.parse(data));
    const n = requests.length;
    const extensionCalls = edit === "remaining"
      ? [
          ["graph_form", { nested: { chunks: [script] } }],
          ["ctx_reduce", { tags: "#3" }],
          ["read", { path: "short.txt" }],
          ["ctx_compress", { id: "trim", edits: [
            { resultTag: 3, mode: "patch", changes: [{ key: "/call/nested/chunks/0", value: "completed" }] },
          ] }],
          undefined,
          ["ctx_expand", { tag: 3, key: "/result" }],
        ]
      : edit
      ? [
          ["graph_form", { nested: { chunks: [script] } }],
          [
            "ctx_compress",
            {
              id: "trim",
              edits: [{ resultTag: 3, mode: "replace", changes: [{ key: "/result", keep: true }] }],
            },
          ],
          ["read", { path: "short.txt" }],
          undefined,
          ["ctx_compress", { id: "trim" }],
          ["ctx_search", { query: "unique-plugin-input", mode: "exact", tokenLimit: 1200, maxChars: 40 }],
          ["ctx_expand", { tag: 3, key: "/call/nested/chunks/0", tokenLimit: 320 }],
          undefined,
          ["ctx_search", { query: "Inspect files.", mode: "exact", limit: 1, tokenLimit: 1200 }],
          undefined,
        ]
      : [
          ["graph_form", { nested: { chunks: [script] } }],
          ["ctx_reduce", { tags: "#2-3" }],
          ["read", { path: "short.txt" }],
        ];
    if (edit && n === 8) {
      const prior = requests[6].messages.filter((m) => m.role === "tool").at(-1).content;
      const hit = JSON.parse(prior.slice(prior.indexOf("{"))).hits?.find((h) => h.role === "assistant");
      if (hit)
        extensionCalls[7] = [
          "ctx_expand",
          {
            id: hit.id,
            version: hit.version,
            offset: hit.readHint.offset,
            tokenLimit: hit.readHint.tokenLimit,
          },
        ];
    }
    if (edit && n === 10) {
      const content = requests[9].messages.filter((m) => m.role === "tool").at(-1).content;
      if (content.includes("{")) {
        const page = JSON.parse(content.slice(content.indexOf("{")));
        if (page.cursor) extensionCalls[9] = ["ctx_search", { ...extensionCalls[8][1], cursor: page.cursor }];
      }
    }
    if (target === "raise" && n === 4) {
      const path = join(cwd, "agent", "dynamite", "config.json");
      const config = JSON.parse(await readFile(path, "utf8"));
      config.threshold.tokens = 20000;
      await writeFile(path, JSON.stringify(config, null, 2));
    }
    const call = target
      ? [
          ["read", { path: "long.txt" }],
          ["ctx_reduce", { tags: "#3" }],
          ["read", { path: "short.txt" }],
          ["read", { path: "short.txt" }],
        ][n - 1]
      : plugin
      ? extensionCalls[n - 1]
      : pressure && n === 3
        ? ["read", { path: "pressure.txt" }]
        : n <= 2
          ? ["read", { path: n === 1 ? "long.txt" : "short.txt" }]
          : n === 3
            ? ["ctx_reduce", { tags: "#3,3" }]
            : undefined;
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: "call-" + n,
              type: "function",
              function: { name: call[0], arguments: JSON.stringify(call[1]) },
            },
          ],
        }
      : { content: "DONE" };
    const completion_tokens = plugin && n === 1 ? 9300 : 200;
    const prompt_tokens = [1000, 10300, pressure ? 19000 : 10630, 11000][n - 1] ?? 11000;
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const [part, finish_reason] of [
      [{ role: "assistant" }, null],
      [delta, null],
      [{}, call ? "tool_calls" : "stop"],
    ]) {
      response.write(
        "data: " +
          JSON.stringify({
            id: "local-" + n,
            object: "chat.completion.chunk",
            model: "probe",
            created: 1,
            choices: [{ index: 0, delta: part, finish_reason }],
            ...(finish_reason
              ? {
                  usage: {
                    prompt_tokens,
                    completion_tokens,
                    total_tokens: prompt_tokens + completion_tokens,
                  },
                }
              : {}),
          }) +
          "\n\n",
      );
    }
    response.end("data: [DONE]\n\n");
  });
  await listenHttp(server);
  try {
    const agent = join(cwd, "agent"),
      session = join(cwd, "session.jsonl");
    const route = { provider: "localtest", model: "probe", api: "openai-completions" };
    const profile = scoped ? join(cwd, "context-profile") : agent;
    await mkdir(agent, { recursive: true });
    await mkdir(join(profile, "dynamite"), { recursive: true });
    await writeFile(
      join(profile, "dynamite", "config.json"),
      JSON.stringify({
        tokenProfiles: [{ ...route, encoding: "o200k_base" }],
        ...(pressure || target
          ? { threshold: { mode: "tokens", tokens: target ? 12500 : 15000 }, protectedTail: { steps: 2, tokens: 1 } }
          : {}),
        ...(plugin ? { protectedTail: { steps: 2, tokens: 1 }, threshold: { mode: "tokens", tokens: 1000 }, queueThresholdTokens: 1 } : {}),
      }),
    );
    await writeFile(
      join(agent, "models.json"),
      JSON.stringify({
        providers: {
          localtest: {
            api: route.api,
            baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
            apiKey: "test-local",
            models: [{ id: "probe", contextWindow: 100000, maxTokens: 512 }],
          },
        },
      }),
    );
    await writeFile(join(cwd, "long.txt"), "hi ".repeat(9000));
    await writeFile(join(cwd, "short.txt"), "second");
    if (pressure) await writeFile(join(cwd, "pressure.txt"), " ok".repeat(8200));
    const extension = join(cwd, "graph.ts");
    if (plugin)
      await writeFile(
        extension,
        `
      import { appendFileSync } from "node:fs";
      export default function(pi) {
        pi.registerTool({
          name:"graph_form", label:"graph", description:"compile graph",
          parameters:{type:"object",properties:{nested:{type:"object",properties:{
            chunks:{type:"array",items:{type:"string"}}},required:["chunks"]}},required:["nested"]},
          async execute(id, args) {
            appendFileSync("runs.txt","1");
            if (args.nested.chunks[0] !== "unique-plugin-input " + "hi ".repeat(9000)) throw Error("edited");
            return {content:[{type:"text",text:"graph-id"}],details:{}};
          },
        });
      }
    `,
      );
    const file = (path) => fileURLToPath(new URL("../" + path, import.meta.url));
    let entry = process.env.DY_TEST_PACKAGE && (edit === "remaining" || pressure === "phase")
      ? join(process.env.DY_TEST_PACKAGE, "index.ts") : file("index.ts");
    if (scoped) {
      const wrapper = join(cwd, "scoped.ts");
      await writeFile(
        wrapper,
        `import { registerDynamite } from ${JSON.stringify(entry.replaceAll("\\", "/"))};
        export default function(pi) { registerDynamite(pi, ${JSON.stringify(profile)}); }`,
      );
      entry = wrapper;
    }
    const env = Object.fromEntries(
      ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP"].map((k) => [k, process.env[k]]),
    );
    async function invoke() {
      const proc = spawn(
        process.execPath,
        [
          file("node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
          "--agent-dir",
          agent,
          "--offline",
          "--no-approve",
          "--no-mcp",
          "--no-skills",
          "--no-prompt-templates",
          "--no-context-files",
          "--no-extensions",
          "-e",
          entry,
          ...(plugin ? ["-e", extension] : []),
          "--tools",
          edit
            ? "read,ctx_reduce,graph_form,ctx_search,ctx_expand,ctx_compress"
            : plugin
              ? "read,ctx_reduce,graph_form"
              : pressure === "phase" ? "read,ctx_reduce,ctx_compress" : "read,ctx_reduce",
          "--model",
          "localtest/probe",
          "--session",
          session,
          "--print",
          "Inspect files.",
        ],
        {
          cwd,
          env: { ...env, HOME: cwd, USERPROFILE: cwd, PI_OFFLINE: "1", DO_NOT_TRACK: "1" },
          timeout: 30000,
        },
      );
      proc.stdin.end();
      let output = "";
      proc.stdout.on("data", (chunk) => (output += chunk));
      proc.stderr.on("data", (chunk) => (output += chunk));
      const [code] = await once(proc, "close");
      assert.equal(code, 0, output.slice(-800));
      return output;
    }
    const output = await invoke();
    if (scoped) {
      assert.doesNotMatch(output, /failed to load|is not a function/i);
      assert.ok(
        (await readdir(join(profile, "dynamite"), { recursive: true })).some((name) =>
          name.endsWith(".sqlite"),
        ),
      );
      assert.ok(!(await readdir(agent)).includes("dynamite"));
    }
    if (target) {
      assert.equal(requests.length, 5, output.slice(-800));
      const sent = requests.map(r => r.messages.filter(m => m.role === "tool").map(m => m.content));
      assert.deepEqual(sent.map(r => r.join("").includes("hi ".repeat(9000))),
        [false, true, true, true, target === "raise"]);
      assert.deepEqual(sent.map(r => r.join("").includes("higher target")), [false, false, false, true, target === "raise"]);
      assert.doesNotMatch(sent[4].at(-1), /higher target/);
      if (target === "raise") assert.equal(sent[4].at(-2),sent[3].at(-1));
      assert.match(sent[3].at(-1), /review target:.*12500.*ready.*higher target.*second/);
      assert.doesNotMatch(sent[3].at(-1), /minimum|ctx_reduce/);
      assert.doesNotMatch(await readFile(session, "utf8"), /higher target/);
      return;
    }
    if (edit === "remaining") {
      assert.equal(requests.length, 5, output.slice(-800));
      const lastTool = i => requests[i].messages.filter(m => m.role === "tool").at(-1).content;
      assert.match(lastTool(3), /review group #2:.*args.*all results marked.*ctx_compress edits \(resultTag 3\)/);
      assert.doesNotMatch(JSON.stringify(requests[3].messages), /graph-id/);
      await invoke();
      assert.equal(requests.length, 7);
      for (const n of [4, 5]) {
        const sent = JSON.stringify(requests[n].messages);
        assert.match(sent, /completed/);
        assert.match(sent, /dynamite-holder/);
        assert.doesNotMatch(sent, /unique-plugin-input|graph-id/);
      }
      assert.match(lastTool(6), /graph-id/);
      assert.equal(await readFile(join(cwd, "runs.txt"), "utf8"), "1");
      assert.doesNotMatch(await readFile(session, "utf8"), /all results marked/);
      return;
    }
    assert.equal(requests.length, 4, output.slice(-800));
    if (edit) {
      assert.ok(JSON.stringify(requests[2]).includes(script));
      const sent = JSON.stringify(requests[3]);
      assert.match(sent, /dynamite-holder/);
      assert.match(sent, /graph-id/);
      assert.ok(!sent.includes(script));
      const more = await invoke();
      const read = (n) => {
        const content = requests[n - 1].messages.filter((m) => m.role === "tool").at(-1).content;
        assert.ok(content.includes("{"), content.slice(0, 180));
        return JSON.parse(content.slice(content.indexOf("{")));
      };
      assert.equal(read(6).edits[0].state, "applied");
      assert.ok(read(7).tokenCount <= 1200);
      const field = read(8);
      assert.equal(field.text, script.slice(0, field.end));
      assert.equal(field.estimated, false);
      assert.ok(field.tokenCount <= 320);
      assert.equal(read(7).hits.length, 1, "current ctx_search invocation must not match itself");
      assert.equal(read(7).hits[0].resident, false);
      assert.ok(
        read(9).text.includes(script.slice(0, 100)),
        "read original script, not the ctx_search query",
      );
      assert.equal(read(9).end, read(7).hits[0].readHint.estimatedEnd);
      assert.equal(requests.length, 11, more.slice(-400));
      assert.equal(read(11).revision, read(10).revision);
      assert.notEqual(read(11).hits[0].id, read(10).hits[0].id);
      assert.equal(await readFile(join(cwd, "runs.txt"), "utf8"), "1");
      assert.ok((await readFile(session, "utf8")).includes(script));
      return;
    }
    const original = await readFile(session, "utf8");
    const results = requests.map((r) => r.messages.filter((m) => m.role === "tool").map((m) => m.content));
    if (plugin) {
      assert.deepEqual(requests[0].tools.map((t) => t.function.name).sort(), [
        "ctx_reduce",
        "graph_form",
        "read",
      ]);
      assert.match(results[1][0], /args #2\/1 90\d\d tok.*assistant #2 output 9300 tok.*graph-id/);
      assert.doesNotMatch(results[1][0], /review group/);
      assert.ok(JSON.stringify(requests[2]).includes(script));
      assert.match(results[2][1], /queued 2 item.*protected/);
      const final = JSON.stringify(requests[3]);
      assert.match(final, /completed tools #2.*graph_form.*#3/);
      assert.doesNotMatch(final, /unique-plugin-input|graph-id|"call-1"/);
      assert.equal(await readFile(join(cwd, "runs.txt"), "utf8"), "1");
      assert.ok(original.includes(script));
      assert.doesNotMatch(original, /completed tools|args #2|assistant #2 output|review group/);
      return;
    }
    assert.deepEqual(requests[0].tools.map((t) => t.function.name).sort(),
      pressure === "phase" ? ["ctx_compress", "ctx_reduce", "read"] : ["ctx_reduce", "read"]);
    assert.match(results[1][0].slice(0, 200), /\[#3\] \[call #2\] \[text 9001 tok\]/);
    assert.doesNotMatch(results[1][0].slice(0, 200), /review/);
    assert.equal(results[2][0], results[1][0]);
    assert.match(results[2][1], /step #2 \+9300 tok; output 200; results #3 ~9100/);
    if (pressure) {
      assert.doesNotMatch(results[2].join(""), /\[review /);
      assert.equal((results[3].join("").match(/\[review /g) ?? []).length, 1);
      assert.match(results[3][2], /review #3: critical cleanup;.*trigger 15000, goal 9000.*still seek ~[1-9].*ctx_reduce/);
      if (pressure === "phase") assert.match(results[3][2], /\[phase review critical; ctx_compress tags #2-3;.*before summary/);
      else assert.doesNotMatch(results[3][2], /phase review/);
      assert.doesNotMatch(original, /\[review #3:|\[phase review/);
      return;
    }
    assert.match(results[3][2], /queued 1 item.*protected/);
    assert.doesNotMatch(results[3][0].slice(0, 200), /review/);
    assert.ok(original.includes("hi ".repeat(9000)));
    assert.doesNotMatch(original, /text 9001 tok|step #2|review #3|\[call #2\]/);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
}
