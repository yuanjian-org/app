import { z } from "zod";
import { procedure, router } from "../trpc";
import { ip } from "../auth";
import { zIdType } from "../../shared/IdType";
import {
  zCaptchaChallenge,
  zCaptchaScope,
  zCaptchaStatus,
} from "../../shared/captcha";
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

const getStatus = procedure
  .use(ip())
  .input(zCaptchaRouteInput)
  .output(zCaptchaStatus)
  .query(async ({ input, ctx }) => {
    const requirement = await getCaptchaRequirement({
      scope: input.scope,
      ip: ctx.ip,
      idType: input.idType ?? undefined,
      id: input.id ?? undefined,
    });

    return {
      required: requirement.required,
      challenge: requirement.required
        ? createCaptchaChallenge(requirement.difficulty)
        : null,
    };
  });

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
  getStatus,
  createChallenge,
});
