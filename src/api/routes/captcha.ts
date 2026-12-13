import { z } from "zod";
import { procedure, router } from "../trpc";
import { ip } from "../auth";
import { zIdType } from "../../shared/IdType";
import { zCaptchaChallenge, zCaptchaScope } from "../../shared/captcha";
import {
  createCaptchaChallenge,
  getCaptchaRequirement,
  maxTargetIdLength,
} from "../captcha";

const zCaptchaRouteInput = z.object({
  scope: zCaptchaScope,
  idType: zIdType.nullable(),
  id: z.string().max(maxTargetIdLength).nullable(),
});

/**
 * Issues a challenge at the difficulty currently required for the caller IP
 * and target ID. Called by the client only after the server has demanded
 * CAPTCHA. This is a mutation (POST) so phone numbers and emails never appear
 * in URLs, and thus never in proxy or CDN access logs.
 */
const createChallenge = procedure
  .use(ip())
  .input(zCaptchaRouteInput)
  .output(zCaptchaChallenge)
  .mutation(async ({ input, ctx }) => {
    const requirement = await getCaptchaRequirement({
      scope: input.scope,
      ip: ctx.ip,
      idType: input.idType ?? undefined,
      id: input.id ?? undefined,
    });

    return createCaptchaChallenge(requirement.difficulty);
  });

export default router({
  createChallenge,
});
