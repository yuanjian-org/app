import { IncomingMessage } from "http";
import { middleware } from "./trpc";
import proxyaddr from "proxy-addr";

export type RequestWithIpInfo = {
  headers?: Record<string, string | string[] | undefined>;
  connection?: { remoteAddress?: string };
  socket?: { remoteAddress?: string };
};

export function resolveClientIp(
  req: RequestWithIpInfo | undefined,
): string | undefined {
  if (!req) {
    return undefined;
  }

  // Determine the trusted proxies from the environment, defaulting to local
  // loopback and local networks.
  const trustedProxies = process.env.TRUSTED_PROXIES
    ? process.env.TRUSTED_PROXIES.split(",").map((s) => s.trim())
    : ["loopback", "linklocal", "uniquelocal"];

  const remoteAddress =
    req.connection?.remoteAddress ?? req.socket?.remoteAddress;
  if (!remoteAddress || !req.headers) {
    return remoteAddress;
  }

  try {
    // Use proxy-addr to securely parse X-Forwarded-For by validating against
    // trusted proxies.
    const normalizedReq = {
      headers: req.headers,
      socket: { remoteAddress },
      connection: { remoteAddress },
    } as IncomingMessage;
    return proxyaddr(normalizedReq, trustedProxies);
  } catch {
    // Fallback in case of parse error.
    return remoteAddress;
  }
}

/**
 * Attach client IP address to the context. Cannot be used in combination with
 * auth*().
 *
 * @param options.log Set to false for high-frequency routes (e.g. passive
 * polling) to avoid log spam.
 */
export const ip = (options?: { log?: boolean }) =>
  middleware(async ({ ctx, next }) => {
    const clientIp = resolveClientIp(ctx.req);

    if (options?.log !== false) {
      const remoteAddress =
        ctx.req.connection?.remoteAddress ?? ctx.req.socket?.remoteAddress;
      console.log(
        `ip() middleware resolved client IP: ${clientIp}` +
          ` | X-Forwarded-For: ${ctx.req.headers["x-forwarded-for"]}` +
          ` | remoteAddress: ${remoteAddress}`,
      );
    }

    return await next({
      ctx: {
        ...ctx,
        ip: clientIp,
      },
    });
  });
