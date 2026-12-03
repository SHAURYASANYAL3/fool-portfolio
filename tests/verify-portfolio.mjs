import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const readJson = (p) => JSON.parse(read(p));

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalExpr(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval exception: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

test("Generated portfolio data matches portfolio.config.json and contains no template leftovers", () => {
  const cfg = readJson("portfolio.config.json");
  const content = readJson("site/content.json");
  const snapshot = readJson("github-snapshot.json");
  const stack = readJson("site/stack.json");
  const wall = readJson("wall.json");
  const indexHtml = read("index.html");
  const siteHtml = read("site/index.html");

  assert.equal(content.owner, cfg.identity.github);
  assert.equal(snapshot.account, cfg.identity.github);
  assert.equal(stack.owner, cfg.identity.github);
  assert.equal(content.about.repo, cfg.identity.github);
  assert.equal(content.links.length, cfg.links.length);
  assert.equal(content.work.length, cfg.work.length);
  assert.equal(content.certifications.length, cfg.certifications.length);
  assert.equal(content.research.length, cfg.research.length);
  assert.equal(content.projects.length, cfg.projects.length);

  const ghLink = content.links.find((l) => l.label === "GitHub");
  const liLink = content.links.find((l) => l.label === "LinkedIn");
  assert.equal(ghLink?.url, "https://github.com/SHAURYASANYAL3/");
  assert.equal(liLink?.url, "https://www.linkedin.com/in/shaurya-sanyal");
  assert.ok(indexHtml.includes(cfg.identity.domain));
  assert.ok(siteHtml.includes(cfg.identity.barTitle));
  assert.ok(wall.files.length > 0, "wall.json should have code snippets");

  for (const file of ["index.html", "site/index.html", "site/editor.js", "site/archive.js", "site/terminal.js", "site/content.json", "github-snapshot.json"]) {
    const text = read(file);
    assert.equal(/alexrivera|\balby\b|ships with omarchy|example\.com/i.test(text), false, `Found template placeholder in ${file}`);
  }
});

test("All public external URLs in content.json and wall.json are valid (no 404s)", async () => {
  const content = readJson("site/content.json");
  const wall = readJson("wall.json");
  const urls = new Set([
    ...content.links.map((l) => l.url),
    ...content.work.map((w) => w.url).filter(Boolean),
    ...content.research.map((r) => r.url).filter(Boolean),
    ...content.projects.map((p) => p.url).filter(Boolean),
    ...wall.files.map((f) => f.url).filter(Boolean),
  ]);

  const botWalledHosts = new Set(["www.linkedin.com", "linkedin.com", "peerlist.io"]);
  const failures = [];
  await Promise.all(
    [...urls].map(async (url) => {
      if (url.startsWith("mailto:")) return;
      const host = new URL(url).hostname;
      if (botWalledHosts.has(host)) return;
      try {
        let res = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(10000) });
        if (res.status === 405 || res.status === 403) {
          res = await fetch(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(10000) });
        }
        if (res.status >= 400) failures.push(`${res.status} ${url}`);
      } catch (err) {
        failures.push(`ERR ${url}: ${err.message}`);
      }
    }),
  );
  assert.deepEqual(failures, [], `Broken external URLs:\n${failures.join("\n")}`);
});

test("Real headless browser renders intro, whoami, research, work, and all projects with zero runtime errors", async (t) => {
  const chrome = findChrome();
  if (!chrome) {
    t.fail("Chrome/Edge executable not found on system");
    return;
  }

  const cfg = readJson("portfolio.config.json");
  const content = readJson("site/content.json");
  const httpPort = await getFreePort();
  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "portfolio-cdp-"));

  const server = spawn("python", ["serve.py", String(httpPort)], { cwd: ROOT, stdio: "ignore" });
  const browser = spawn(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let client;
  try {
    await waitForHttp(`http://127.0.0.1:${httpPort}/`);
    const targetsRes = await waitForHttp(`http://127.0.0.1:${cdpPort}/json/list`);
    const targets = await targetsRes.json();
    const pageTarget = targets.find((x) => x.type === "page") || targets[0];
    assert.ok(pageTarget?.webSocketDebuggerUrl, "Expected CDP page target");

    client = new CDPClient(pageTarget.webSocketDebuggerUrl);
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Network.enable");

    const consoleErrors = [];
    const pageExceptions = [];
    const httpErrors = [];

    client.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method === "Runtime.exceptionThrown") {
        pageExceptions.push(msg.params.exceptionDetails?.text || "Runtime exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
      } else if (msg.method === "Network.responseReceived") {
        const { url, status } = msg.params.response;
        const isOptionalFace = /\/face(-track\.json|\.webm|\.mp4)(\?|$)/.test(url);
        if (url.startsWith(`http://127.0.0.1:${httpPort}`) && status >= 400 && !url.endsWith("/api/seen") && !isOptionalFace) {
          httpErrors.push(`${status} ${url}`);
        }
      }
    });

    // 1. Intro page
    await client.send("Page.navigate", { url: `http://127.0.0.1:${httpPort}/` });
    await new Promise((r) => setTimeout(r, 1200));
    const intro = await client.evalExpr(`({
      title: document.title,
      brand: document.querySelector('.brand span')?.textContent,
      gh: document.querySelector('.switch a')?.href,
      note: document.querySelector('.note')?.textContent,
      hasCanvas: Boolean(document.querySelector('canvas.wall'))
    })`);
    assert.equal(intro.title, cfg.identity.domain);
    assert.equal(intro.brand, cfg.identity.domain);
    assert.equal(intro.gh, "https://github.com/SHAURYASANYAL3");
    assert.ok(intro.note?.includes(cfg.identity.tagline));
    assert.equal(intro.hasCanvas, true);

    // 2. Editor page with reduced motion so all buffers render immediately and deterministically
    await client.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await client.send("Page.navigate", { url: `http://127.0.0.1:${httpPort}/site/` });
    await new Promise((r) => setTimeout(r, 1200));

    const whoamiText = await client.evalExpr(`document.querySelector('.buffer')?.textContent || ''`);
    assert.ok(whoamiText.includes("Baba Institute of Technology & Sciences"), "whoami missing education");
    assert.ok(whoamiText.includes("Shinraya Tech Labs"), "whoami missing lab");
    assert.ok(whoamiText.includes("github"), "whoami missing github link");
    assert.ok(whoamiText.includes("linkedin"), "whoami missing linkedin link");

    // 3. Navigate hash routes for research, work, more, stack, themes, and every project
    const hashes = ["research", "work", "more", "stack", "themes", ...content.projects.map((p) => p.repo)];
    for (const h of hashes) {
      await client.evalExpr(`location.hash = ${JSON.stringify("#" + h)}`);
      await new Promise((r) => setTimeout(r, 180));
      const state = await client.evalExpr(`({
        hash: location.hash,
        winbar: document.querySelector('.winbar')?.textContent || '',
        bufLen: (document.querySelector('.buffer')?.textContent || '').length,
        kind: document.querySelector('.buffer')?.dataset.kind || ''
      })`);
      assert.equal(state.hash, `#${h}`);
      assert.ok(state.bufLen > 20, `Buffer empty for #${h}`);
      if (h === "research") {
        const resText = await client.evalExpr(`document.querySelector('.buffer')?.textContent || ''`);
        for (const paper of cfg.research) {
          assert.ok(resText.includes(paper.title), `Missing research paper in DOM: ${paper.title}`);
        }
      }
      if (h === "work") {
        const workText = await client.evalExpr(`document.querySelector('.buffer')?.textContent || ''`);
        for (const role of cfg.work) {
          assert.ok(workText.includes(role.title), `Missing work role in DOM: ${role.title}`);
        }
        for (const cert of cfg.certifications) {
          assert.ok(workText.includes(cert.title), `Missing cert in DOM: ${cert.title}`);
        }
      }
    }

    assert.deepEqual(pageExceptions, [], `Page exceptions: ${pageExceptions.join("; ")}`);
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join("; ")}`);
    assert.deepEqual(httpErrors, [], `HTTP errors: ${httpErrors.join("; ")}`);
  } finally {
    try {
      await client?.send("Browser.close");
    } catch {}
    client?.close();
    browser.kill();
    server.kill();
    await new Promise((r) => setTimeout(r, 400));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
  }
});
