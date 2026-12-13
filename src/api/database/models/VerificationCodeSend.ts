import { Column, Table, Model, AllowNull } from "sequelize-typescript";
import { BOOLEAN, TEXT } from "sequelize";

/**
 * One row per user-initiated verification code (OTP) sent via SMS or email.
 * Used to enforce sliding-window send limits that protect the SMS and email
 * quotas. Outbound system notifications are not recorded here. Rows older than
 * 32 days are purged by purgeOldData().
 */
@Table({
  updatedAt: false,
  indexes: [{ fields: ["channel", "createdAt"] }, { fields: ["createdAt"] }],
})
export default class VerificationCodeSend extends Model {
  // "sms" or "email".
  @AllowNull(false)
  @Column(TEXT)
  channel: string;

  // Whether the SMS was sent to a non-China phone number.
  @AllowNull(false)
  @Column(BOOLEAN)
  international: boolean;

  // Normalized recipient phone number or lowercase email address.
  @AllowNull(false)
  @Column(TEXT)
  target: string;

  // Client IP bucket from normalizeIp(), or null if unknown.
  @Column(TEXT)
  ip: string | null;
}
