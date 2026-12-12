import crypto from "crypto";
import { expect } from "chai";
import {
  captchaInvalidMessage,
  captchaRequiredMessage,
  countLeadingZeroBits,
  isCaptchaErrorMessage,
  sha256Bytes,
  solveCaptchaChallenge,
  verifyProofOfWork,
} from "./captcha";

describe("shared/captcha", () => {
  it("computes SHA-256 matching Node crypto across UTF-8 inputs", () => {
    const samples = [
      "",
      "abc",
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "a".repeat(128),
      "远见教育基金会🔐:12345",
    ];

    for (const sample of samples) {
      const actualHex = Buffer.from(sha256Bytes(sample)).toString("hex");
      const expectedHex = crypto
        .createHash("sha256")
        .update(sample)
        .digest("hex");
      expect(actualHex).to.equal(expectedHex);
    }
  });

  it("counts leading zero bits accurately", () => {
    expect(countLeadingZeroBits(new Uint8Array([0x80, 0x00]))).to.equal(0);
    expect(countLeadingZeroBits(new Uint8Array([0x0f, 0xff]))).to.equal(4);
    expect(countLeadingZeroBits(new Uint8Array([0x00, 0x01]))).to.equal(15);
    expect(countLeadingZeroBits(new Uint8Array([0x00, 0x00, 0x20]))).to.equal(
      18,
    );
  });

  it("solves Proof-of-Work and rejects malformed nonces", async () => {
    const challenge = {
      challengeToken: "header.signature",
      salt: "0123456789abcdef0123456789abcdef",
      difficulty: 10,
    };

    const solution = await solveCaptchaChallenge(challenge, { chunkSize: 128 });
    expect(solution.startsWith("header.signature.")).to.equal(true);
    const nonce = solution.slice("header.signature.".length);

    expect(verifyProofOfWork(challenge.salt, nonce, 10)).to.equal(true);
    expect(verifyProofOfWork(challenge.salt, "not-a-number", 10)).to.equal(
      false,
    );
    expect(verifyProofOfWork(challenge.salt, nonce, -1)).to.equal(false);
    expect(verifyProofOfWork(challenge.salt, nonce, 33)).to.equal(false);
  });

  it("aborts Proof-of-Work solving when shouldAbort returns true", async () => {
    let aborted = false;
    try {
      await solveCaptchaChallenge(
        {
          challengeToken: "tok",
          salt: "fedcba9876543210fedcba9876543210",
          difficulty: 24,
        },
        {
          chunkSize: 16,
          shouldAbort: () => {
            aborted = true;
            return true;
          },
        },
      );
      expect.fail("Expected solveCaptchaChallenge to abort");
    } catch (err) {
      expect(aborted).to.equal(true);
      expect((err as Error).message).to.equal("CAPTCHA_SOLVE_ABORTED");
    }
  });

  it("recognizes CAPTCHA error messages", () => {
    expect(isCaptchaErrorMessage(captchaRequiredMessage)).to.equal(true);
    expect(isCaptchaErrorMessage(`糟糕！${captchaInvalidMessage}`)).to.equal(
      true,
    );
    expect(isCaptchaErrorMessage("登录失败，请检查邮箱和密码。")).to.equal(
      false,
    );
    expect(isCaptchaErrorMessage(null)).to.equal(false);
  });
});
