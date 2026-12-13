import { z } from "zod";
import { Op, Transaction } from "sequelize";
import { procedure, router } from "../trpc";
import { authUser } from "../auth";
import db from "../database/db";
import sequelize from "../database/sequelize";
import {
  getVerificationCodeLimitDashboard,
  liftVerificationCodeLimit,
  restoreVerificationCodeLimit,
} from "../verificationCodeLimits";
import {
  SearchedUserForLimit,
  verificationLimitAdminRoles,
  zSearchedUserForLimit,
  zVerificationLimitDashboard,
  zVerificationLimitMutationInput,
} from "shared/VerificationCodeLimits";

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

export async function searchUsersForLimitImpl(
  query: string,
  transaction?: Transaction,
): Promise<SearchedUserForLimit[]> {
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > 100) {
    return [];
  }
  const pattern = `%${escapeLikePattern(trimmed)}%`;

  const users = await db.User.findAll({
    where: {
      mergedTo: null,
      [Op.and]: [
        {
          [Op.or]: [{ phone: { [Op.ne]: null } }, { email: { [Op.ne]: null } }],
        },
        {
          [Op.or]: [
            { name: { [Op.iLike]: pattern } },
            { pinyin: { [Op.iLike]: pattern } },
            { phone: { [Op.iLike]: pattern } },
            { email: { [Op.iLike]: pattern } },
          ],
        },
      ],
    },
    attributes: ["id", "name", "phone", "email"],
    order: [["pinyin", "ASC"]],
    limit: 20,
    transaction,
  });

  return users.map((u) => ({
    id: u.id,
    name: u.name,
    phone: u.phone,
    email: u.email,
  }));
}

const getDashboard = procedure
  .use(authUser(verificationLimitAdminRoles))
  .output(zVerificationLimitDashboard)
  .query(async () => {
    return await getVerificationCodeLimitDashboard();
  });

const lift = procedure
  .use(authUser(verificationLimitAdminRoles))
  .input(zVerificationLimitMutationInput)
  .output(
    z.object({
      expiresAt: z.string(),
      subject: z.string(),
    }),
  )
  .mutation(async ({ ctx: { me }, input }) => {
    const result = await sequelize.transaction(async (transaction) => {
      return await liftVerificationCodeLimit({
        input,
        liftedByUserId: me.id,
        transaction,
      });
    });
    return {
      expiresAt: result.expiresAt.toISOString(),
      subject: result.subject,
    };
  });

const restore = procedure
  .use(authUser(verificationLimitAdminRoles))
  .input(zVerificationLimitMutationInput)
  .mutation(async ({ input }) => {
    await sequelize.transaction(async (transaction) => {
      await restoreVerificationCodeLimit({ input, transaction });
    });
  });

const searchUsers = procedure
  .use(authUser(verificationLimitAdminRoles))
  .input(z.object({ query: z.string() }))
  .output(z.array(zSearchedUserForLimit))
  .query(async ({ input }) => {
    return await searchUsersForLimitImpl(input.query);
  });

export default router({
  getDashboard,
  lift,
  restore,
  searchUsers,
});
