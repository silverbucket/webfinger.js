(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    // CommonJS/Node.js environment
    const result = factory();
    module.exports = result;
    module.exports.default = result;
  } else if (typeof define === 'function' && define.amd) {
    // AMD environment
    define([], factory);
  } else {
    // Browser environment
    root.WebFinger = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
'use strict';
// webfinger.js v3.1.1

// src/webfinger.ts
/*!
 * webfinger.js
 *   http://github.com/silverbucket/webfinger.js
 *
 * Developed and Maintained by:
 *   Nick Jennings <nick@silverbucket.net>
 *
 * webfinger.js is released under the MIT License (see LICENSE).
 *
 * You are free to use, modify, and distribute this software under the terms
 * of the MIT License. All copyright information must remain.
 *
 */
var LINK_URI_MAPS = {
  "http://webfinger.net/rel/avatar": "avatar",
  remotestorage: "remotestorage",
  "http://tools.ietf.org/id/draft-dejong-remotestorage": "remotestorage",
  remoteStorage: "remotestorage",
  "http://www.packetizer.com/rel/share": "share",
  "http://webfinger.net/rel/profile-page": "profile",
  me: "profile",
  vcard: "vcard",
  blog: "blog",
  "http://packetizer.com/rel/blog": "blog",
  "http://schemas.google.com/g/2010#updates-from": "updates",
  "https://camlistore.org/rel/server": "camilstore"
};
var LINK_PROPERTIES = {
  avatar: [],
  remotestorage: [],
  blog: [],
  vcard: [],
  updates: [],
  share: [],
  profile: [],
  camlistore: []
};
var URIS = ["webfinger", "host-meta", "host-meta.json"];
var IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d{2}|[1-9]?\\d)";
var IPV4_REGEX = new RegExp(`^(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}$`);
var IPV4_CAPTURE_REGEX = new RegExp(`^(${IPV4_OCTET})\\.(${IPV4_OCTET})\\.(${IPV4_OCTET})\\.(${IPV4_OCTET})$`);
var LOCALHOST_REGEX = /^localhost(?:\.localdomain)?(?::\d+)?$/;
var NUMERIC_PORT_REGEX = /^\d+$/;
var HOSTNAME_REGEX = /^[a-zA-Z0-9.-]+$/;
var LOCALHOST_127_REGEX = /^127\.(?:\d{1,3}\.){2}\d{1,3}$/;
function parseIPv4Address(address) {
  const match = address.match(IPV4_CAPTURE_REGEX);
  return match ? match.slice(1).map(Number) : null;
}
function parseIPv6Address(address) {
  let normalized = address.toLowerCase();
  const embeddedIPv4 = normalized.substring(normalized.lastIndexOf(":") + 1);
  const ipv4 = parseIPv4Address(embeddedIPv4);
  if (ipv4) {
    normalized = `${normalized.substring(0, normalized.lastIndexOf(":"))}:${(ipv4[0] << 8 | ipv4[1]).toString(16)}:${(ipv4[2] << 8 | ipv4[3]).toString(16)}`;
  }
  if (!/^[0-9a-f:]+$/.test(normalized) || normalized.indexOf("::") !== normalized.lastIndexOf("::")) {
    return null;
  }
  const compressed = normalized.includes("::");
  const [left = "", right = ""] = normalized.split("::");
  const leftGroups = left ? left.split(":") : [];
  const rightGroups = compressed && right ? right.split(":") : [];
  const missingGroups = 8 - leftGroups.length - rightGroups.length;
  if (!compressed && leftGroups.length !== 8 || compressed && missingGroups < 1) {
    return null;
  }
  const groups = compressed ? [...leftGroups, ...Array(missingGroups).fill("0"), ...rightGroups] : leftGroups;
  const parsed = groups.map((group) => Number.parseInt(group, 16));
  return parsed.length === 8 && parsed.every((group) => group >= 0 && group <= 65535) ? parsed : null;
}
function isPrivateIPv4(octets) {
  const [a, b] = octets;
  return a === 0 || a === 10 || a === 127 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 169 && b === 254 || a === 100 && b >= 64 && b <= 127 || a >= 224 && a <= 239 || a >= 240;
}

class WebFingerError extends Error {
  status;
  constructor(message, status) {
    super(message);
    this.name = "WebFingerError";
    this.status = status;
  }
}

class WebFinger {
  static default;
  config;
  constructor(cfg = {}) {
    this.config = {
      tls_only: typeof cfg.tls_only !== "undefined" ? cfg.tls_only : true,
      uri_fallback: typeof cfg.uri_fallback !== "undefined" ? cfg.uri_fallback : false,
      request_timeout: typeof cfg.request_timeout !== "undefined" ? cfg.request_timeout : 1e4,
      allow_private_addresses: typeof cfg.allow_private_addresses !== "undefined" ? cfg.allow_private_addresses : false
    };
  }
  async fetchJRD(url, redirectCount = 0) {
    if (redirectCount > 3) {
      throw new WebFingerError("too many redirects");
    }
    const abortController = new AbortController;
    const timeoutId = setTimeout(() => {
      abortController.abort();
    }, this.config.request_timeout);
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/jrd+json, application/json" },
        redirect: "manual",
        signal: abortController.signal
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          throw new WebFingerError("redirect without location header");
        }
        let redirectUrl;
        try {
          redirectUrl = new URL(location, url);
        } catch {
          throw new WebFingerError("invalid redirect URL");
        }
        try {
          await this.resolveAndValidateHost(redirectUrl.host);
        } catch (err) {
          if (err instanceof WebFingerError) {
            throw new WebFingerError("redirect to private or internal address blocked");
          }
          throw err;
        }
        clearTimeout(timeoutId);
        return this.fetchJRD(redirectUrl.toString(), redirectCount + 1);
      }
      if (response.status === 404) {
        throw new WebFingerError("resource not found", 404);
      } else if (!response.ok) {
        throw new WebFingerError("error during request", response.status);
      }
      const contentType = response.headers.get("content-type") || "";
      const lowerContentType = contentType.toLowerCase();
      const mainType = lowerContentType.split(";")[0].trim();
      if (mainType === "application/jrd+json") {} else if (mainType === "application/json") {
        console.debug(`WebFinger: Server uses "application/json" instead of RFC 7033 recommended "application/jrd+json".`);
      } else {
        console.warn(`WebFinger: Server returned unexpected content-type "${contentType}". ` + 'Expected "application/jrd+json" per RFC 7033.');
      }
      const responseText = await response.text();
      if (WebFinger.isValidJSON(responseText)) {
        return responseText;
      } else {
        throw new WebFingerError("invalid json");
      }
    } catch (error) {
      if (abortController.signal.aborted) {
        throw new WebFingerError("request timed out");
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }
  static isValidJSON(str) {
    try {
      JSON.parse(str);
    } catch {
      return false;
    }
    return true;
  }
  static isLocalhost(host) {
    return LOCALHOST_REGEX.test(host);
  }
  static isPrivateAddress(host) {
    let cleanHost = host;
    if (cleanHost.startsWith("[") && cleanHost.includes("]:")) {
      cleanHost = cleanHost.substring(1, cleanHost.lastIndexOf("]:"));
    } else if (cleanHost.startsWith("[") && cleanHost.endsWith("]")) {
      cleanHost = cleanHost.substring(1, cleanHost.length - 1);
    } else if (cleanHost.includes(":")) {
      const colonCount = (cleanHost.match(/:/g) || []).length;
      if (colonCount === 1) {
        const parts = cleanHost.split(":");
        const hostPart = parts[0];
        const portPart = parts[1];
        if (portPart && !NUMERIC_PORT_REGEX.test(portPart)) {
          throw new WebFingerError("invalid host format");
        }
        if (hostPart.match(IPV4_REGEX) || hostPart.match(HOSTNAME_REGEX)) {
          cleanHost = hostPart;
        }
      }
    }
    if (cleanHost === "localhost" || cleanHost === "127.0.0.1" || cleanHost.match(LOCALHOST_127_REGEX) || cleanHost === "::1" || cleanHost === "localhost.localdomain") {
      return true;
    }
    const ipv4 = parseIPv4Address(cleanHost);
    if (ipv4) {
      return isPrivateIPv4(ipv4);
    }
    const ipv6 = parseIPv6Address(cleanHost);
    if (ipv6) {
      const isMapped = ipv6.slice(0, 5).every((group) => group === 0) && ipv6[5] === 65535;
      const isCompatible = ipv6.slice(0, 6).every((group) => group === 0);
      const isWellKnownNat64 = ipv6[0] === 100 && ipv6[1] === 65435 && ipv6.slice(2, 6).every((group) => group === 0);
      if (isMapped || isCompatible || isWellKnownNat64) {
        return isPrivateIPv4([
          ipv6[6] >> 8,
          ipv6[6] & 255,
          ipv6[7] >> 8,
          ipv6[7] & 255
        ]);
      }
      const firstGroup = ipv6[0];
      return (firstGroup & 65024) === 64512 || firstGroup === 100 && ipv6[1] === 65435 && ipv6[2] === 1 || (firstGroup & 65472) === 65152 || (firstGroup & 65280) === 65280;
    }
    return false;
  }
  static getExplicitPort(host) {
    if (host.startsWith("[")) {
      const ipv6PortSeparator = host.lastIndexOf("]:");
      if (ipv6PortSeparator !== -1) {
        const port = host.substring(ipv6PortSeparator + 2);
        if (!NUMERIC_PORT_REGEX.test(port)) {
          throw new WebFingerError("invalid host format");
        }
        return port;
      }
      return;
    }
    const colonCount = (host.match(/:/g) || []).length;
    if (colonCount === 1) {
      const [, port = ""] = host.split(":");
      if (!port || !NUMERIC_PORT_REGEX.test(port)) {
        throw new WebFingerError("invalid host format");
      }
      return port;
    }
    return;
  }
  static parseAddress(address) {
    const cleaned = address.replace(/ /g, "");
    if (cleaned.includes("://")) {
      let url;
      try {
        url = new URL(cleaned);
      } catch {
        throw new WebFingerError("invalid URI format");
      }
      if (!url.hostname) {
        throw new WebFingerError("could not determine host from address");
      }
      return { host: url.host };
    }
    const parts = cleaned.replace(/^acct:/i, "").split("@");
    if (parts.length !== 2 || !parts[1]) {
      throw new WebFingerError("invalid useraddress format");
    }
    return { host: parts[1], user: parts[0] };
  }
  static encodeResource(resource) {
    return encodeURIComponent(resource).replace(/%3A/gi, ":").replace(/%40/g, "@").replace(/%2F/gi, "/");
  }
  async resolveAndValidateHost(rawHost) {
    const normalized = WebFinger.normalizeHost(rawHost);
    if (!this.config.allow_private_addresses) {
      if (WebFinger.isPrivateAddress(normalized.host)) {
        throw new WebFingerError("private or internal addresses are not allowed");
      }
      await this.validateDNSResolution(normalized.hostname);
    }
    return normalized;
  }
  static normalizeHost(host) {
    const hostParts = host.split("/");
    const cleanHost = hostParts[0];
    if (!cleanHost || cleanHost.length === 0) {
      throw new WebFingerError("invalid host format");
    }
    if (/[?# @]/.test(cleanHost)) {
      throw new WebFingerError("invalid characters in host");
    }
    const explicitPort = WebFinger.getExplicitPort(cleanHost);
    let parsedHost;
    try {
      parsedHost = new URL(`http://${cleanHost}`);
    } catch {
      throw new WebFingerError("invalid host format");
    }
    const hostname = parsedHost.hostname;
    const normalizedHost = explicitPort ? `${hostname}:${explicitPort}` : parsedHost.host || hostname;
    return {
      host: normalizedHost,
      hostname
    };
  }
  static async processJRD(URL2, JRDstring) {
    const parsedJRD = JSON.parse(JRDstring);
    if (typeof parsedJRD !== "object" || typeof parsedJRD.links !== "object") {
      if (typeof parsedJRD.error !== "undefined") {
        throw new WebFingerError(parsedJRD.error);
      } else {
        throw new WebFingerError("unknown response from server");
      }
    }
    const result = {
      object: parsedJRD,
      idx: {
        properties: {
          name: undefined
        },
        links: JSON.parse(JSON.stringify(LINK_PROPERTIES))
      }
    };
    const links = Array.isArray(parsedJRD.links) ? parsedJRD.links : [];
    links.map(function(link) {
      if (Object.prototype.hasOwnProperty.call(LINK_URI_MAPS, String(link.rel))) {
        const mappedKey = LINK_URI_MAPS[String(link.rel)];
        if (result.idx.links[mappedKey]) {
          const entry = {
            href: String(link.href || ""),
            rel: String(link.rel || "")
          };
          Object.keys(link).map(function(item) {
            if (typeof link[item] === "object" && link[item] !== null) {
              entry[item] = link[item];
            } else {
              entry[item] = String(link[item]);
            }
          });
          result.idx.links[mappedKey].push(entry);
        }
      }
    });
    const props = parsedJRD.properties || {};
    for (const key in props) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        if (key === "http://packetizer.com/ns/name") {
          result.idx.properties.name = props[key];
        }
      }
    }
    return result;
  }
  async validateDNSResolution(hostname) {
    if (hostname.match(IPV4_REGEX) || hostname.includes(":") || hostname === "localhost") {
      return;
    }
    const isNodeJS = typeof process !== "undefined" && process.versions?.node;
    if (isNodeJS) {
      const dns = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:dns")?.promises : null;
      if (dns) {
        try {
          const lookups = [
            dns.resolve4(hostname).catch(() => []),
            dns.resolve6(hostname).catch(() => [])
          ];
          if (typeof dns.lookup === "function") {
            lookups.push(Promise.resolve().then(() => dns.lookup(hostname, { all: true })).then((records) => {
              const list = Array.isArray(records) ? records : [records];
              return list.map((record) => record?.address).filter((address) => typeof address === "string");
            }).catch(() => []));
          }
          const settled = await Promise.allSettled(lookups);
          const addresses = settled.flatMap((result) => result.status === "fulfilled" ? result.value : []);
          for (const ip of addresses) {
            if (WebFinger.isPrivateAddress(ip)) {
              throw new WebFingerError(`hostname ${hostname} resolves to private address ${ip}`);
            }
          }
        } catch (error) {
          if (error instanceof WebFingerError) {
            throw error;
          }
        }
      }
    }
  }
  async lookup(address) {
    if (!address) {
      throw new WebFingerError("address is required");
    }
    const { host: rawHost, user } = WebFinger.parseAddress(address);
    const { host } = await this.resolveAndValidateHost(rawHost);
    let uri_index = 0;
    let protocol = "https";
    if (WebFinger.isLocalhost(host)) {
      protocol = "http";
    }
    const resource = WebFinger.encodeResource(user === undefined ? address.replace(/ /g, "") : `acct:${user.normalize("NFC")}@${host}`);
    const __buildURL = () => {
      return protocol + "://" + host + "/.well-known/" + URIS[uri_index] + "?resource=" + resource;
    };
    const __fallbackChecks = async (err) => {
      if (this.config.uri_fallback && uri_index !== URIS.length - 1) {
        uri_index = uri_index + 1;
        return __call();
      } else if (!this.config.tls_only && protocol === "https") {
        uri_index = 0;
        protocol = "http";
        return __call();
      } else {
        throw err instanceof Error ? err : new WebFingerError(String(err));
      }
    };
    const __call = async () => {
      const URL2 = __buildURL();
      try {
        const JRD = await this.fetchJRD(URL2);
        return WebFinger.processJRD(URL2, JRD);
      } catch (err) {
        return await __fallbackChecks(err);
      }
    };
    return __call();
  }
  async lookupLink(address, rel) {
    if (Object.prototype.hasOwnProperty.call(LINK_PROPERTIES, rel)) {
      const p = await this.lookup(address);
      const links = p.idx.links[rel];
      if (links.length === 0) {
        return Promise.reject('no links found with rel="' + rel + '"');
      } else {
        return Promise.resolve(links[0]);
      }
    } else {
      return Promise.reject("unsupported rel " + rel);
    }
  }
}
WebFinger.default = WebFinger;

// Return the WebFinger class (defined above)
return WebFinger;

}));