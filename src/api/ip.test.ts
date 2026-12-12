import { expect } from "chai";
import sinon from "sinon";
import { ip, resolveClientIp } from "./ip";

describe("ip() middleware", () => {
  let envProxySettings: string | undefined;

  beforeEach(() => {
    envProxySettings = process.env.TRUSTED_PROXIES;
  });

  afterEach(() => {
    if (envProxySettings === undefined) {
      delete process.env.TRUSTED_PROXIES;
    } else {
      process.env.TRUSTED_PROXIES = envProxySettings;
    }
    sinon.restore();
  });

  it("should return a tRPC middleware with the expected internal structure", () => {
    process.env.TRUSTED_PROXIES = "loopback";
    const mw = ip();

    // The middleware is an object that contains _middlewares array
    expect(mw).to.have.property("_middlewares");
    expect((mw as any)._middlewares).to.be.an("array");
    expect((mw as any)._middlewares.length).to.be.greaterThan(0);
  });

  it("should successfully invoke the internal middleware function setting the correct IP", async () => {
    process.env.TRUSTED_PROXIES = "loopback";
    const mw = ip();
    const mwFunc = (mw as any)._middlewares[0];

    const next = sinon.stub().resolves({ ok: true });
    const ctx = {
      req: {
        headers: { "x-forwarded-for": "203.0.113.195, 127.0.0.1" },
        connection: { remoteAddress: "127.0.0.1" },
      },
    };

    await mwFunc({ ctx, next } as any);

    void expect(next.calledOnce).to.be.true;
    expect(next.firstCall.args[0].ctx.ip).to.equal("203.0.113.195");
  });

  it("should successfully invoke the internal middleware function rejecting untrusted proxy", async () => {
    process.env.TRUSTED_PROXIES = "loopback";
    const mw = ip();
    const mwFunc = (mw as any)._middlewares[0];

    const next = sinon.stub().resolves({ ok: true });
    const ctx = {
      req: {
        headers: { "x-forwarded-for": "203.0.113.195, 10.0.0.5" },
        connection: { remoteAddress: "10.0.0.5" },
      },
    };

    await mwFunc({ ctx, next } as any);

    void expect(next.calledOnce).to.be.true;
    // 10.0.0.5 is not trusted, so proxy-addr rejects the header and fallback
    // kicks in
    expect(next.firstCall.args[0].ctx.ip).to.equal("10.0.0.5");
  });

  it("skips logging when log is false but still resolves the IP", async () => {
    process.env.TRUSTED_PROXIES = "loopback";
    type MiddlewareFn = (opts: {
      ctx: unknown;
      next: sinon.SinonStub;
    }) => Promise<unknown>;
    const mw = ip({ log: false }) as unknown as {
      _middlewares: MiddlewareFn[];
    };
    const logStub = sinon.stub(console, "log");
    const next = sinon.stub().resolves({ ok: true });
    const ctx = {
      req: {
        headers: { "x-forwarded-for": "203.0.113.9" },
        connection: { remoteAddress: "127.0.0.1" },
      },
    };

    await mw._middlewares[0]({ ctx, next });

    expect(logStub.callCount).to.equal(0);
    expect(next.firstCall.args[0].ctx.ip).to.equal("203.0.113.9");
  });
});

describe("resolveClientIp", () => {
  const origTrustedProxies = process.env.TRUSTED_PROXIES;

  afterEach(() => {
    if (origTrustedProxies === undefined) {
      delete process.env.TRUSTED_PROXIES;
    } else {
      process.env.TRUSTED_PROXIES = origTrustedProxies;
    }
  });

  it("returns undefined when req or remoteAddress is missing", () => {
    expect(resolveClientIp(undefined)).to.equal(undefined);
    expect(resolveClientIp({ headers: {} })).to.equal(undefined);
  });

  it("parses X-Forwarded-For when socket has IP and connection is {}", () => {
    delete process.env.TRUSTED_PROXIES;
    const resolved = resolveClientIp({
      headers: { "x-forwarded-for": "203.0.113.42" },
      connection: {},
      socket: { remoteAddress: "127.0.0.1" },
    });
    expect(resolved).to.equal("203.0.113.42");
  });

  it("extracts rightmost untrusted hop across trusted proxies", () => {
    delete process.env.TRUSTED_PROXIES;
    const resolved = resolveClientIp({
      headers: { "x-forwarded-for": "198.51.100.9, 203.0.113.55, 10.0.0.2" },
      socket: { remoteAddress: "127.0.0.1" },
    });
    expect(resolved).to.equal("203.0.113.55");
  });

  it("ignores spoofed X-Forwarded-For from untrusted direct peers", () => {
    delete process.env.TRUSTED_PROXIES;
    const resolved = resolveClientIp({
      headers: { "x-forwarded-for": "198.51.100.1" },
      connection: { remoteAddress: "203.0.113.99" },
    });
    expect(resolved).to.equal("203.0.113.99");
  });

  it("honors custom TRUSTED_PROXIES environment configuration", () => {
    process.env.TRUSTED_PROXIES = "203.0.113.99, 127.0.0.1";
    const resolved = resolveClientIp({
      headers: { "x-forwarded-for": "198.51.100.77" },
      connection: {},
      socket: { remoteAddress: "203.0.113.99" },
    });
    expect(resolved).to.equal("198.51.100.77");
  });
});
