import { Op, Transaction } from "sequelize";
import { NotificationType } from "shared/UserPreference";
import db from "./database/db";
import { sms } from "./sms";
import { email } from "./email";
import getBaseUrl from "shared/getBaseUrl";
import invariant from "shared/invariant";
import Role from "shared/Role";
import sequelize from "./database/sequelize";

type Templates = {
  // AokSend email template id.
  email: string;
  // Submail SMS template ids.
  domesticSms: string;
  internationalSms: string;
};

// Deduplication window: 10 seconds in milliseconds.
const dedupeWindowMs = 10 * 1000;

// Cache map storing deduplication keys and their last sent timestamps.
const recentNotifications = new Map<string, number>();

/**
 * Clear the deduplication cache. Primarily used in unit tests.
 */
export function clearNotificationDedupeCache() {
  recentNotifications.clear();
}

/**
 * Generates a unique deduplication key for a notification.
 */
function getDedupeKey(
  type: NotificationType,
  userIds: string[],
  templates: Templates,
  templateVariables: Record<string, string>,
  options?: NotifyOptions,
): string {
  const sortedUserIds = [...userIds].sort();
  return JSON.stringify({
    type,
    userIds: sortedUserIds,
    templates,
    templateVariables,
    ...(options?.skipSms ? { skipSms: true } : {}),
  });
}

/**
 * Cleans up expired entries from recentNotifications to prevent memory leaks.
 */
function cleanupRecentNotifications(now: number) {
  if (recentNotifications.size > 100) {
    for (const [key, timestamp] of recentNotifications.entries()) {
      if (now - timestamp >= dedupeWindowMs) {
        recentNotifications.delete(key);
      }
    }
  }
}

export type NotifyOptions = {
  // When true, send only email and skip SMS (used for SMS quota alerts).
  skipSms?: boolean;
};

export function notifyRolesIgnoreError(
  roles: Role[],
  subject: string,
  content: string,
  options?: NotifyOptions,
) {
  const logError = (e: unknown) => {
    console.log(
      `notifyRolesIgnoreError() ignored error: ${roles}, ${subject}, ${e}`,
    );
  };
  try {
    // Do not use the transaction from the caller so the caller can proceed
    // without waiting for us.
    void sequelize.transaction(async (transaction) => {
      try {
        await notifyRoles(roles, subject, content, transaction, options);
      } catch (e) {
        logError(e);
      }
    });
  } catch (e) {
    logError(e);
  }
}

export async function notifyRoles(
  roles: Role[],
  subject: string,
  content: string,
  transaction: Transaction,
  options?: NotifyOptions,
) {
  const userIds: Set<string> = new Set();
  for (const role of roles) {
    const users = await db.User.findAll({
      where: { roles: { [Op.contains]: [role] } },
      attributes: ["id"],
      transaction,
    });
    users.forEach((u) => userIds.add(u.id));
  }
  await notify(
    "基础",
    Array.from(userIds),
    {
      email: "E_114706970517",
      domesticSms: "JCGmM2",
      internationalSms: "2VFsY",
    },
    {
      subject,
      content,
    },
    transaction,
    options,
  );
}

/**
 * `templateVariables` should include variables needed for all three templates.
 */
export async function notify(
  type: NotificationType,
  userIds: string[],
  templates: Templates,
  templateVariables: Record<string, string>,
  transaction: Transaction,
  options?: NotifyOptions,
) {
  invariant(
    templates.email.trim().length > 0,
    "templates.email must not be empty",
  );
  invariant(
    templates.domesticSms.trim().length > 0,
    "templates.domesticSms must not be empty",
  );
  invariant(
    templates.internationalSms.trim().length > 0,
    "templates.internationalSms must not be empty",
  );

  const now = Date.now();
  cleanupRecentNotifications(now);

  const dedupeKey = getDedupeKey(
    type,
    userIds,
    templates,
    templateVariables,
    options,
  );
  const lastSent = recentNotifications.get(dedupeKey);

  if (lastSent && now - lastSent < dedupeWindowMs) {
    console.log(
      `Suppressing duplicate notification within ${dedupeWindowMs}ms window:` +
        ` ${templateVariables.subject ?? dedupeKey}`,
    );
    return;
  }

  recentNotifications.set(dedupeKey, now);

  const users = await db.User.findAll({
    where: { id: { [Op.in]: userIds } },
    attributes: ["email", "phone", "preference"],
    transaction,
  });

  const smsUsers = users.filter(
    (u) =>
      u.phone &&
      !u.preference?.smsDisabled?.includes("基础") &&
      !u.preference?.smsDisabled?.includes(type),
  );
  const smsPromise = options?.skipSms
    ? Promise.resolve()
    : sms(
        templates.domesticSms,
        templates.internationalSms,
        smsUsers.map((u) => ({
          to: u.phone!,
          vars: templateVariables,
        })),
      );

  const emailUsers = users.filter(
    (u) =>
      u.email &&
      !u.preference?.emailDisabled?.includes("基础") &&
      !u.preference?.emailDisabled?.includes(type),
  );
  const emailPromise = email(
    emailUsers.map((u) => u.email!),
    templates.email,
    templateVariables,
    getBaseUrl(),
  );

  // Parallelize to speed up the function
  await Promise.all([smsPromise, emailPromise]);
}
