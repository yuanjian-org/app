import { middleware } from "./trpc";
import proxyaddr from "proxy-addr";
import net from "net";

/**
 * Attach client IP address to the context. Cannot be used in combination with
 * auth*().
 */
export const ip = () =>
  middleware(async ({ ctx, next }) => {
    // Determine the trusted proxies from the environment, defaulting to local
    // loopback and local networks
    const trustedProxies = process.env.TRUSTED_PROXIES
      ? process.env.TRUSTED_PROXIES.split(",").map((s) => s.trim())
      : ["loopback", "linklocal", "uniquelocal"];
    let clientIp: string | undefined;

    try {
      // Use proxy-addr to securely parse X-Forwarded-For by validating against
      // trusted proxies. NOTE: proxy-addr works with standard node
      // IncomingMessage request objects.
      clientIp = proxyaddr(ctx.req, trustedProxies);
    } catch {
      // Fallback in case of parse error
      clientIp = ctx.req.connection.remoteAddress;
    }

    console.log(
      `ip() middleware resolved client IP: ${clientIp} | X-Forwarded-For: ${ctx.req.headers["x-forwarded-for"]} | remoteAddress: ${ctx.req.connection?.remoteAddress}`,
    );

    return await next({
      ctx: {
        ...ctx,
        ip: clientIp,
      },
    });
  });

const maxIpLength = 128;

/**
 * Expands an IPv6 address (without zone ID) into 8 hextets, or returns
 * undefined if it cannot be parsed.
 */
function expandIpv6(addr: string): number[] | undefined {
  let text = addr;
  const tail: number[] = [];
  const lastColon = text.lastIndexOf(":");
  const maybeV4 = text.slice(lastColon + 1);
  if (net.isIPv4(maybeV4)) {
    const o = maybeV4.split(".").map(Number);
    tail.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
    text = text.slice(0, lastColon + 1) + "0";
  }
  const halves = text.split("::");
  if (halves.length > 2) {
    return undefined;
  }
  const parse = (h: string) =>
    h === "" ? [] : h.split(":").map((x) => parseInt(x, 16));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if (tail.length > 0) {
    // Replace the "0" placeholder with the two IPv4-derived hextets.
    (halves.length === 2 ? rest : head).pop();
  }
  const fill = 8 - head.length - rest.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) {
    return undefined;
  }
  const out = [...head, ...new Array<number>(fill).fill(0), ...rest, ...tail];
  return out.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff)
    ? out
    : undefined;
}

/**
 * Canonicalizes a client IP into a rate-limiting bucket. IPv4-mapped IPv6
 * addresses collapse to plain IPv4, and IPv6 addresses are bucketed by /64
 * because a single client typically controls an entire /64 prefix and could
 * otherwise rotate addresses to get fresh limits.
 */
export function normalizeIp(ip: string | undefined): string | undefined {
  const trimmed = ip?.trim();
  if (!trimmed || trimmed.length > maxIpLength) {
    return undefined;
  }
  const withoutZone = trimmed.split("%")[0].toLowerCase();
  if (net.isIPv4(withoutZone)) {
    return withoutZone;
  }
  const candidateV6 = withoutZone.endsWith("/64")
    ? withoutZone.slice(0, -3)
    : withoutZone;
  if (!net.isIPv6(candidateV6)) {
    return trimmed;
  }
  const hextets = expandIpv6(candidateV6);
  if (!hextets) {
    return trimmed;
  }
  const isV4Mapped =
    !withoutZone.endsWith("/64") &&
    hextets.slice(0, 5).every((x) => x === 0) &&
    hextets[5] === 0xffff;
  if (isV4Mapped) {
    return [
      hextets[6] >> 8,
      hextets[6] & 0xff,
      hextets[7] >> 8,
      hextets[7] & 0xff,
    ].join(".");
  }
  const prefix = hextets
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(":");
  return `${prefix}::/64`;
}

export function isValidIpBucket(ip: string): boolean {
  const normalized = normalizeIp(ip);
  if (!normalized) {
    return false;
  }
  if (net.isIPv4(normalized)) {
    return true;
  }
  if (normalized.endsWith("/64")) {
    return net.isIPv6(normalized.slice(0, -3));
  }
  return false;
}
