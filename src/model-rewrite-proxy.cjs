const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const listenHost = process.env.LISTEN_HOST || "127.0.0.1";
const listenPort = Number(process.env.LISTEN_PORT || 8787);

const configPath =
  process.env.PROXY_CONFIG_PATH ||
  path.join(__dirname, "..", "config", "proxy-config.json");

if (!fs.existsSync(configPath)) {
  console.error("Missing proxy config: " + configPath);
  process.exit(1);
}

// Re-read the config whenever the file changes on disk, so model-map updates
// written by scripts/sync-models.cjs take effect without restarting the proxy.
// If a reload fails (for example the file is mid-write), keep the last good
// config and retry on the next request.
var activeConfig = null;
var activeProviders = {};
var activeConfigStamp = null;
var lastConfigError = "";

function loadProviders() {
  const stat = fs.statSync(configPath);
  const mtimeMs = typeof stat.mtimeMs === "number" ? stat.mtimeMs : stat.mtime.getTime();
  const stamp = mtimeMs + ":" + stat.size;
  if (activeConfig && stamp === activeConfigStamp) {
    return activeProviders;
  }

  const nextConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const nextProviders = (nextConfig && nextConfig.providers) || {};
  if (Object.keys(nextProviders).length === 0) {
    throw new Error("No providers defined in " + configPath);
  }

  const isReload = activeConfig !== null;
  activeConfig = nextConfig;
  activeProviders = nextProviders;
  activeConfigStamp = stamp;
  if (isReload) {
    console.error("Proxy config reloaded: " + Object.keys(nextProviders).join(", "));
  }
  return activeProviders;
}

function getProviders() {
  try {
    lastConfigError = "";
    return loadProviders();
  } catch (error) {
    if (!activeConfig) {
      throw error;
    }
    const message = String((error && error.message) || error);
    if (message !== lastConfigError) {
      lastConfigError = message;
      console.error("Proxy config reload failed, keeping previous config: " + message);
    }
    return activeProviders;
  }
}

// Initial load; invalid config still fails startup as before.
getProviders();

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// Auto mode's server-side safety check is an Anthropic-only feature. Third-party
// upstreams reject or ignore `safeguards` and the betas that go with it, so drop
// them and let Claude Code fall back to its built-in safety check.
var AUTO_MODE_BETA_PREFIXES = [
  "dangerous-tool-use-",
  "evaluate-safeguards-",
  "auto-mode-classifier-",
];

function stripAutoModeBetas(value) {
  if (!value) {
    return value;
  }
  var tokens = String(value).split(",");
  var kept = [];
  tokens.forEach(function (token) {
    var trimmed = token.trim();
    if (!trimmed) {
      return;
    }
    for (var i = 0; i < AUTO_MODE_BETA_PREFIXES.length; i++) {
      if (trimmed.indexOf(AUTO_MODE_BETA_PREFIXES[i]) === 0) {
        return;
      }
    }
    kept.push(trimmed);
  });
  return kept.join(",");
}

function rewriteJsonBody(body, contentType, modelMap) {
  if (!body.length || !contentType || contentType.indexOf("application/json") === -1) {
    return { body: body, rewritten: null };
  }

  try {
    const payload = JSON.parse(body.toString("utf8"));
    const notes = [];
    const original = payload.model;
    if (original) {
      const mapped = modelMap[original];
      if (mapped) {
        payload.model = mapped;
        notes.push(original + " -> " + mapped);
      }
    }

    if (Object.prototype.hasOwnProperty.call(payload, "safeguards")) {
      delete payload.safeguards;
      notes.push("stripped safeguards");
    }

    if (notes.length === 0) {
      return { body: body, rewritten: null };
    }

    return {
      body: Buffer.from(JSON.stringify(payload)),
      rewritten: notes.join("; "),
    };
  } catch (_error) {
    return { body: body, rewritten: null };
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = String(req.url || "/");

  // /<provider>/rest/of/path -> provider + remaining path
  const match = reqUrl.match(/^\/([^/]+)(\/.*)?$/);
  if (!match) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid path, expected /<provider>/..." }));
    return;
  }

  const providerName = match[1];
  const remaining = match[2] || "/";

  const providers = getProviders();
  const provider = providers[providerName];
  if (!provider) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({
      error: "Unknown provider: " + providerName,
      available: Object.keys(providers),
    }));
    return;
  }

  // Intercept model discovery: Claude Code requires /v1/models to return official
  // Claude model IDs. Upstream third-party endpoints often 404 or return non-Claude
  // names, so synthesize an Anthropic-format response from the provider's map keys.
  const pathOnly = remaining.split("?")[0];
  if (req.method === "GET" && pathOnly === "/v1/models") {
    const modelIds = Object.keys(provider.map || {});
    const data = modelIds.map(function (id) {
      return {
        id: id,
        display_name: id,
        created_at: "2025-01-01T00:00:00Z",
        type: "model",
      };
    });
    const payload = {
      data: data,
      has_more: false,
      first_id: modelIds[0] || null,
      last_id: modelIds[modelIds.length - 1] || null,
    };
    const body = Buffer.from(JSON.stringify(payload));
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": body.length,
    });
    res.end(body);
    console.error("[" + providerName + "] GET /v1/models -> synthetic (" + modelIds.length + " models)");
    return;
  }

  // Auto mode's agent-work review endpoint is Anthropic-only. Answer locally as
  // "unsupported" so clients fall back to the built-in safety check instead of
  // hitting a 404/400 from third-party upstreams.
  if (req.method === "POST" && pathOnly === "/v1/messages/evaluate_safeguards") {
    await readBody(req);
    const payload = {
      safeguard_results: [{ type: "dangerous_tool_use", status: { type: "unsupported" } }],
    };
    const body = Buffer.from(JSON.stringify(payload));
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": body.length,
    });
    res.end(body);
    console.error("[" + providerName + "] POST /v1/messages/evaluate_safeguards -> unsupported");
    return;
  }

  const upstreamRoot = new URL(
    provider.upstream.endsWith("/") ? provider.upstream : provider.upstream + "/",
  );
  const upstreamUrl = new URL(remaining.replace(/^\/+/, ""), upstreamRoot);

  const originalBody = await readBody(req);
  const rewritten = rewriteJsonBody(
    originalBody,
    String(req.headers["content-type"] || ""),
    provider.map || {},
  );

  const headers = Object.assign({}, req.headers);
  headers.host = upstreamUrl.host;
  headers["content-length"] = Buffer.byteLength(rewritten.body);
  delete headers["accept-encoding"];

  if (headers["anthropic-beta"]) {
    headers["anthropic-beta"] = stripAutoModeBetas(headers["anthropic-beta"]);
    if (!headers["anthropic-beta"]) {
      delete headers["anthropic-beta"];
    }
  }

  // Optional per-provider headers (e.g. a fixed session id some gateways
  // require). Applied after copying client headers so they always win.
  if (provider.headers) {
    Object.keys(provider.headers).forEach(function (name) {
      headers[name.toLowerCase()] = provider.headers[name];
    });
  }

  const transport = upstreamUrl.protocol === "https:" ? https : http;
  const upstreamReq = transport.request(
    upstreamUrl,
    {
      method: req.method,
      headers: headers,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );

  upstreamReq.on("error", (error) => {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: error.message }));
  });

  if (rewritten.rewritten) {
    console.error("[" + providerName + "] " + rewritten.rewritten);
  } else {
    console.error("[" + providerName + "] " + req.method + " " + remaining + " (no model rewrite)");
  }

  upstreamReq.end(rewritten.body);
});

server.listen(listenPort, listenHost, () => {
  console.error(
    "Model rewrite proxy listening on http://" + listenHost + ":" + listenPort,
  );
  console.error("Providers:");
  const providers = getProviders();
  Object.keys(providers).forEach(function (name) {
    console.error("  /" + name + "/ -> " + providers[name].upstream);
  });
});
