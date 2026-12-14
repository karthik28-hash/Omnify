import dotenv from "dotenv";
import dns from "node:dns";
import { Resolver } from "node:dns/promises";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { neon, neonConfig } from "@neondatabase/serverless";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../.env"), quiet: true });

const FALLBACK_DNS_SERVERS = [
  "1.1.1.1",
  "8.8.8.8",
  "2606:4700:4700::1111",
  "2001:4860:4860::8888",
];
const DNS_CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const DNS_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EREFUSED",
  "ESERVFAIL",
  "ETIMEOUT",
]);

const dnsCache = new Map();
const fallbackResolver = new Resolver();
fallbackResolver.setServers(FALLBACK_DNS_SERVERS);

/**
 * Redact any PostgreSQL credentials or connection URIs from error text.
 */
function sanitizeErrorText(text) {
  return String(text || "").replace(
    /postgres(?:ql)?:\/\/[^\s'"]+/gi,
    "postgresql://[REDACTED]",
  );
}

/**
 * Extract the deepest cause/sourceError and error code for diagnostics.
 */
function unwrapError(error) {
  let current = error;
  let code = error?.code;
  let hostname = error?.hostname;
  let syscall = error?.syscall;

  while (current && typeof current === "object") {
    if (!code && current.code) code = current.code;
    if (!hostname && current.hostname) hostname = current.hostname;
    if (!syscall && current.syscall) syscall = current.syscall;
    current = current.sourceError || current.cause || null;
  }

  return {
    code: code || undefined,
    hostname: hostname || undefined,
    syscall: syscall || undefined,
    message: sanitizeErrorText(error?.message || String(error)),
  };
}

/**
 * Classify database errors without exposing credentials or connection URLs.
 */
export function classifyDatabaseError(error) {
  const details = unwrapError(error);
  const combined = `${details.code || ""} ${details.message}`;

  let category = "DATABASE_ERROR";
  let summary = "Database query or connection failed";

  if (
    (details.code && DNS_ERROR_CODES.has(details.code)) ||
    /getaddrinfo/i.test(details.message)
  ) {
    category = "DNS_FAILURE";
    summary = details.hostname
      ? `DNS resolution failed for database host (${details.hostname})`
      : "DNS resolution failed for database host";
  } else if (
    details.code === "ETIMEDOUT" ||
    details.code === "UND_ERR_CONNECT_TIMEOUT" ||
    details.code === "ESOCKETTIMEDOUT" ||
    error?.name === "AbortError" ||
    /timeout|timed out/i.test(details.message)
  ) {
    category = "TIMEOUT";
    summary = "Database connection timed out";
  } else if (
    details.code === "28P01" ||
    details.code === "28000" ||
    /password authentication failed|authentication failed|role .* does not exist/i.test(
      details.message,
    )
  ) {
    category = "AUTH_FAILURE";
    summary = "Database authentication failed";
  } else if (
    /ERR_TLS|CERT|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|TLS/i.test(combined)
  ) {
    category = "SSL_FAILURE";
    summary = "Database SSL/TLS handshake failed";
  } else if (
    ["ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH", "EPIPE"].includes(
      details.code,
    )
  ) {
    category = "NETWORK_FAILURE";
    summary = "Network connection to database failed";
  }

  return {
    category,
    summary,
    code: details.code,
    syscall: details.syscall,
    hostname: details.hostname,
    message: details.message,
  };
}

function isDnsError(error) {
  const { code, message } = unwrapError(error);
  return (code && DNS_ERROR_CODES.has(code)) || /getaddrinfo/i.test(message);
}

/**
 * Resolve A/AAAA records using public DNS resolvers when the OS resolver fails.
 */
async function resolveHostWithFallback(hostname) {
  const cached = dnsCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.addresses;
  }

  const [v4Result, v6Result] = await Promise.allSettled([
    fallbackResolver.resolve4(hostname),
    fallbackResolver.resolve6(hostname),
  ]);

  const addresses = [];
  if (v4Result.status === "fulfilled") {
    for (const address of v4Result.value) {
      addresses.push({ address, family: 4 });
    }
  }
  if (v6Result.status === "fulfilled") {
    for (const address of v6Result.value) {
      addresses.push({ address, family: 6 });
    }
  }

  if (addresses.length === 0) {
    const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
    err.code = "ENOTFOUND";
    err.syscall = "getaddrinfo";
    err.hostname = hostname;
    throw err;
  }

  dnsCache.set(hostname, {
    addresses,
    expiresAt: Date.now() + DNS_CACHE_TTL_MS,
  });
  return addresses;
}

/**
 * Perform an HTTPS request using pre-resolved addresses while keeping TLS SNI
 * and certificate hostname verification intact.
 */
async function httpsFetchWithFallbackDns(url, init = {}) {
  const parsedUrl = new URL(url);
  const addresses = await resolveHostWithFallback(parsedUrl.hostname);

  const lookup = (hostname, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }

    if (hostname !== parsedUrl.hostname) {
      return dns.lookup(hostname, options, callback);
    }

    const requestedFamily = options?.family;
    const filtered =
      requestedFamily === 4 || requestedFamily === 6
        ? addresses.filter((entry) => entry.family === requestedFamily)
        : addresses;
    const candidates = filtered.length > 0 ? filtered : addresses;

    if (options?.all) {
      return callback(null, candidates);
    }
    return callback(null, candidates[0].address, candidates[0].family);
  };

  return new Promise((resolve, reject) => {
    const headers = new Headers(init.headers || {});
    if (!headers.has("host")) {
      headers.set("host", parsedUrl.host);
    }

    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: init.method || "GET",
        headers: Object.fromEntries(headers.entries()),
        servername: parsedUrl.hostname,
        rejectUnauthorized: true,
        lookup,
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const status = res.statusCode ?? 500;
          const bodyBuffer = Buffer.concat(chunks);
          const responseHeaders = new Headers();

          for (const [key, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) {
              for (const item of value) responseHeaders.append(key, item);
            } else if (value !== undefined) {
              responseHeaders.set(key, value);
            }
          }

          const body = status === 204 || status === 304 ? null : bodyBuffer;
          resolve(
            new Response(body, {
              status,
              statusText: res.statusMessage || "",
              headers: responseHeaders,
            }),
          );
        });
      },
    );

    req.on("timeout", () => {
      const timeoutErr = new Error(
        `Database HTTPS request timed out after ${REQUEST_TIMEOUT_MS}ms`,
      );
      timeoutErr.code = "ETIMEDOUT";
      req.destroy(timeoutErr);
    });

    req.on("error", reject);

    if (init.signal) {
      if (init.signal.aborted) {
        req.destroy(init.signal.reason || new DOMException("Aborted", "AbortError"));
        return;
      }
      const onAbort = () => {
        req.destroy(init.signal.reason || new DOMException("Aborted", "AbortError"));
      };
      init.signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => init.signal.removeEventListener("abort", onAbort));
    }

    if (init.body !== undefined && init.body !== null) {
      req.write(init.body);
    }
    req.end();
  });
}

/**
 * Use standard fetch first; if the local/ISP OS DNS refuses or fails to resolve
 * the Neon endpoint, fall back to public DNS resolvers via node:https.
 */
async function neonFetchWithDnsFallback(url, init) {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (!isDnsError(error)) {
      throw error;
    }
    return httpsFetchWithFallbackDns(url, init);
  }
}

function validateDatabaseUrl(databaseUrl) {
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not configured in the environment.");
  }

  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL.");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `Unsupported DATABASE_URL protocol "${parsed.protocol}". Expected postgresql://.`,
    );
  }

  if (!parsed.hostname || !parsed.pathname || parsed.pathname === "/") {
    throw new Error("DATABASE_URL is missing a valid hostname or database name.");
  }
}

const databaseUrl = process.env.DATABASE_URL;
validateDatabaseUrl(databaseUrl);

neonConfig.fetchFunction = neonFetchWithDnsFallback;

const sql = neon(databaseUrl);

/**
 * Verify live PostgreSQL connectivity with a real query.
 */
export async function verifyDatabaseConnection({ retries = 1 } = {}) {
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const result = await sql`SELECT 1 AS connection_test`;
      if (result?.[0]?.connection_test !== 1) {
        throw new Error("Unexpected response from PostgreSQL health query.");
      }
      return result[0];
    } catch (error) {
      lastError = error;
      const info = classifyDatabaseError(error);
      const isTransient =
        info.category === "TIMEOUT" ||
        info.category === "DNS_FAILURE" ||
        info.category === "NETWORK_FAILURE";

      if (attempt < retries && isTransient) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      break;
    }
  }

  const info = classifyDatabaseError(lastError);
  const codeSuffix = info.code ? ` [${info.code}]` : "";
  console.error(
    `Database connection check failed (${info.category})${codeSuffix}: ${info.summary}`,
  );
  throw lastError;
}

export default sql;
