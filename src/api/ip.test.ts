import { expect } from "chai";
import sinon from "sinon";
import { ip, isValidIpBucket, normalizeIp } from "./ip";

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
});

describe("normalizeIp()", () => {
  it("canonicalizes IPv4, IPv4-mapped IPv6, and IPv6 /64 buckets", () => {
    expect(normalizeIp(" 203.0.113.7 ")).to.equal("203.0.113.7");
    expect(normalizeIp("::ffff:203.0.113.7")).to.equal("203.0.113.7");
    expect(normalizeIp("::FFFF:cb00:7107")).to.equal("203.0.113.7");
    expect(normalizeIp("2001:db8:1:2:3:4:5:6")).to.equal("2001:db8:1:2::/64");
    expect(normalizeIp("2001:DB8:1:2::abcd")).to.equal("2001:db8:1:2::/64");
    expect(normalizeIp("2001:db8:1:2::/64")).to.equal("2001:db8:1:2::/64");
    expect(normalizeIp("2001:DB8:0001:0002::/64")).to.equal(
      "2001:db8:1:2::/64",
    );
    expect(normalizeIp("2001:db8::1")).to.equal("2001:db8:0:0::/64");
    expect(normalizeIp("fe80::1%eth0")).to.equal("fe80:0:0:0::/64");
    expect(normalizeIp("64:ff9b::198.51.100.1")).to.equal("64:ff9b:0:0::/64");
    expect(normalizeIp("unknown")).to.equal("unknown");
    expect(normalizeIp("   ")).to.equal(undefined);
    expect(normalizeIp(undefined)).to.equal(undefined);
    expect(normalizeIp("a".repeat(200))).to.equal(undefined);

    expect(isValidIpBucket("203.0.113.7")).to.equal(true);
    expect(isValidIpBucket("2001:db8:1:2::1")).to.equal(true);
    expect(isValidIpBucket("2001:db8:1:2::/64")).to.equal(true);
    expect(isValidIpBucket("not-an-ip")).to.equal(false);
    expect(isValidIpBucket("")).to.equal(false);
  });
});
